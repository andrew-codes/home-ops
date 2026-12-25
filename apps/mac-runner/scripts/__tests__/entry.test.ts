import { execFileSync, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  readSightings,
  walkFunction,
  writeNeedle,
} from "../../test-support/canary-walk"

const root = path.resolve(__dirname, "..", "..", "..", "..")
const entry = path.join(root, "apps", "mac-runner", "scripts", "deploy.sh")

/**
 * Starts the deploy the way the app's Secrets does, with the password in MAC_RUNNER_PASSWORD and
 * every option given, so it reads nothing from 1Password. The ssh it finds first on PATH is a
 * stand-in that records the walk below the test and fails as an unreachable Mac would, so nothing
 * leaves this computer; the op beside it records that it ran. HOME is the test's folder, so the
 * Mac's known hosts file is looked for there and never in the operator's own.
 */
const startDeploy = (
  extraEnv: Record<string, string>,
  command: string[] = [entry],
) => {
  const dir = mkdtempSync(path.join(tmpdir(), "mac-runner-entry-"))
  const canary = `canary-${randomBytes(8).toString("hex")}`
  writeNeedle(dir, canary)
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  writeFileSync(
    path.join(bin, "ssh"),
    `#!/bin/sh\n${walkFunction(dir, process.pid)}\nwalk "$@"\nexit 255\n`,
    { mode: 0o755 },
  )
  writeFileSync(
    path.join(bin, "op"),
    `#!/bin/sh\ntouch '${dir}/op-ran'\nexit 1\n`,
    { mode: 0o755 },
  )
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "operator",
    "-f",
    path.join(dir, "operator"),
  ])
  // Jest runs under Nx here, and the agent socket would reach the operator's own keys.
  const { NX_TASK_TARGET_PROJECT, SSH_AUTH_SOCK, ...ambient } = process.env
  const env: NodeJS.ProcessEnv = {
    ...ambient,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    MAC_RUNNER_PASSWORD: canary,
    ...extraEnv,
  }
  const [program, ...args] = command
  const run = spawnSync(
    program,
    [
      ...args,
      "--host=192.0.2.10",
      "--user=admin",
      `--sshPublicKeysFile=${path.join(dir, "operator.pub")}`,
    ],
    { cwd: root, encoding: "utf8", env, timeout: 60_000 },
  )
  const result = {
    run,
    output: `${run.stdout}${run.stderr}`,
    sightings: readSightings(dir),
    opRan: existsSync(path.join(dir, "op-ran")),
    canary,
  }
  rmSync(dir, { recursive: true, force: true })
  return result
}

// Intent: the captain's choice on the review of the Mac mini deploy, "Pass the password directly
// for this deploy and test the entry point": started as the app's Secrets starts it, the deploy
// hands the password to no other program's arguments or environment. ssh is the first program
// the deploy starts after it reads the options. ps shows another process's environment only on
// macOS, so the walk runs only there.
;(process.platform === "darwin" ? test : test.skip)(
  "the program the app's Secrets starts keeps the password out of every process below it",
  () => {
    const { run, output, sightings, opRan, canary } = startDeploy({})
    expect(run.error).toBeUndefined()
    expect(run.status).toBe(1)
    expect(output).not.toContain(canary)
    expect(opRan).toBe(false)
    // The walk reached the process the test started (the entry, now running yarn) and read it.
    expect(
      sightings.find((sighting) => sighting.pid === run.pid),
    ).toMatchObject({ held: "no" })
    expect(sightings.filter((sighting) => sighting.held !== "no")).toEqual([])
  },
  90_000,
)

// Intent: the same choice, and the review finding that the script must keep the password
// unexported: a shell started with a variable of the script's own name already exported keeps it
// exported after the script assigns the password to it, so every program below would inherit it.
;(process.platform === "darwin" ? test : test.skip)(
  "the entry keeps the password unexported when its own variable name came in exported",
  () => {
    const { run, sightings, canary, output } = startDeploy({
      password: "exported-before-the-entry",
    })
    expect(run.status).toBe(1)
    expect(output).not.toContain(canary)
    expect(
      sightings.find((sighting) => sighting.pid === run.pid),
    ).toMatchObject({ held: "no" })
    expect(sightings.filter((sighting) => sighting.held !== "no")).toEqual([])
  },
  90_000,
)

// Intent: the review finding that the app's Secrets starts a private copy of the script from
// outside the checkout, in the checkout's folder: the copy still finds the deploy and reaches ssh.
;(process.platform === "darwin" ? test : test.skip)(
  "a copy of the entry outside the checkout runs the checkout's deploy",
  () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "mac-runner-copy-"))
    const copy = path.join(elsewhere, "deploy.sh")
    copyFileSync(entry, copy)
    try {
      const { run, sightings, canary, output } = startDeploy({}, [copy])
      expect(run.status).toBe(1)
      expect(output).not.toContain(canary)
      expect(
        sightings.find((sighting) => sighting.pid === run.pid),
      ).toMatchObject({ held: "no" })
      expect(sightings.filter((sighting) => sighting.held !== "no")).toEqual([])
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  },
  90_000,
)

// Intent: the same choice: Nx keeps every variable of the run in its own environment and hands it
// to every task, so a password that came through Nx stops the deploy before it starts any program.
test("the entry refuses a password that came through Nx", () => {
  const { run, output, sightings, opRan, canary } = startDeploy({
    NX_TASK_TARGET_PROJECT: "mac-runner",
  })
  expect(run.status).toBe(1)
  expect(output).toContain("reached the deploy through Nx")
  expect(output).not.toContain(canary)
  expect(sightings).toEqual([])
  expect(opRan).toBe(false)
})

// Intent: the same choice: the deploy itself refuses a password left in its environment, where
// every program it starts would inherit it.
test("the deploy refuses a password in its own environment", () => {
  const { run, output, sightings, opRan, canary } = startDeploy({}, [
    "yarn",
    "node",
    path.join(root, "apps", "mac-runner", "scripts", "deploy-entry.js"),
  ])
  expect(run.status).toBe(1)
  expect(output).toContain("MAC_RUNNER_PASSWORD is in the deploy's environment")
  expect(output).not.toContain(canary)
  expect(sightings).toEqual([])
  expect(opRan).toBe(false)
}, 60_000)
