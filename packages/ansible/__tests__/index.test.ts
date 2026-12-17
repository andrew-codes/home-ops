import { describe, expect, test } from "@jest/globals"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { buildPlaybookCommand, writeSecretVarsFile } from "../src/index"

describe("buildPlaybookCommand", () => {
  test("pins the python interpreter when no vars are given", () => {
    const command = buildPlaybookCommand("play.yml", ["10.0.0.1"])

    expect(command).toContain(
      `--extra-vars '{"ansible_python_interpreter":"/usr/bin/python3"}'`,
    )
    expect(command).toContain(`--inventory "10.0.0.1,"`)
  })

  test("keeps caller vars alongside the pinned interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a", "b"], {
      observability_host: "10.0.0.2",
    })

    expect(command).toContain(`"ansible_python_interpreter":"/usr/bin/python3"`)
    expect(command).toContain(`"observability_host":"10.0.0.2"`)
    expect(command).toContain(`--inventory "a,b,"`)
  })

  test("lets a caller override the interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a"], {
      ansible_python_interpreter: "/usr/bin/python3.11",
    })

    expect(command).toContain(
      `"ansible_python_interpreter":"/usr/bin/python3.11"`,
    )
    expect(command).not.toContain(`"/usr/bin/python3"`)
  })

  test("passes the private key when given", () => {
    expect(buildPlaybookCommand("play.yml", ["a"], {}, "/k")).toContain(
      "--private-key /k",
    )
  })
})

describe("secret variables", () => {
  test("loads them from a file, so the values stay off the command line", () => {
    const command = buildPlaybookCommand(
      "play.yml",
      ["a"],
      { ssh_public_key: "ssh-ed25519 AAAA" },
      undefined,
      "/tmp/ansible-secrets-x/secret-vars.json",
    )

    expect(command).toContain(
      `--extra-vars '@/tmp/ansible-secrets-x/secret-vars.json'`,
    )
    expect(command).not.toContain("ansible_password")
  })

  test("adds no secrets argument when there is no secrets file", () => {
    expect(buildPlaybookCommand("play.yml", ["a"])).not.toContain("@")
  })

  test("writes the file readable by its owner only and removes it afterwards", async () => {
    const secret = `pa'ss"word $(touch /tmp/pwned)`
    const { path, cleanup } = await writeSecretVarsFile({
      ansible_password: secret,
    })

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ansible_password: secret,
    })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)

    await cleanup()
    await expect(stat(dirname(path))).rejects.toThrow()
  })
})

describe("runPlaybook", () => {
  const secret = "tskey-auth-kTestNotReal-abcdef"

  // A stand-in ansible-playbook that copies the secrets file it was given, then ends
  // with exit code $ENDING or, for a signal, runs until the test stops it.
  const ansiblePlaybook = `#!/bin/sh
for arg in "$@"; do
  case "$arg" in @*) cat "\${arg#@}" > "$RECORD.part"; mv "$RECORD.part" "$RECORD" ;; esac
done
case "$ENDING" in SIG*) exec sleep 60 ;; *) exit "$ENDING" ;; esac
`
  // Loads src/index.ts the way the nx invoke executor loads a deploy script.
  const deployScript = `
    require("esbuild-register/dist/node").register()
    require("./src/index.ts")
      .runPlaybook("play.yml", ["192.0.2.1"], {}, undefined, { authKey: "${secret}" })
      .then(() => process.exit(0), () => process.exit(1))
  `

  // The rule this holds: however a run ends, short of SIGKILL or a power cut, no file
  // with the secrets stays behind. These are all the endings runPlaybook knows.
  test.each([
    { ending: "0", exitCode: 0, signal: null },
    { ending: "3", exitCode: 1, signal: null },
    { ending: "SIGINT", exitCode: null, signal: "SIGINT" },
    { ending: "SIGTERM", exitCode: null, signal: "SIGTERM" },
    { ending: "SIGHUP", exitCode: null, signal: "SIGHUP" },
  ])(
    "leaves no secrets file behind when the run ends with $ending",
    async ({ ending, exitCode, signal }) => {
      const directory = mkdtempSync(join(tmpdir(), "run-playbook-"))
      const bin = join(directory, "bin")
      const temp = join(directory, "tmp")
      const record = join(directory, "record.json")
      mkdirSync(bin)
      mkdirSync(temp)
      writeFileSync(join(bin, "ansible-playbook"), ansiblePlaybook, {
        mode: 0o755,
      })
      const child = spawn(process.execPath, ["-e", deployScript], {
        cwd: join(__dirname, ".."),
        // Its own process group, so the stand-in can be stopped with it.
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: temp,
          RECORD: record,
          ENDING: ending,
        },
      })
      const ended = once(child, "exit")
      try {
        if (signal) {
          while (!existsSync(record) && child.exitCode === null) {
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
          expect(readdirSync(temp)).toHaveLength(1)
          child.kill(signal as NodeJS.Signals)
        }

        expect(await ended).toEqual([exitCode, signal])
        expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
          authKey: secret,
        })
        expect(readdirSync(temp)).toEqual([])
      } finally {
        try {
          process.kill(-child.pid!, "SIGKILL")
        } catch {
          // ESRCH: the group is already gone.
        }
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
