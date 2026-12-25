import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the captain's ask that a deploy tries the harmless check first and stops before it deletes
// anything, when a step is not yet proven on the Mac (HOO-981). The check reads sysadminctl's help: a
// build without -autologin stops the deploy, and one with it passes. The expected outcome is typed here.
const play = path.join(__dirname, "fixtures", "preflight-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const run = (help: string) => {
  const root = mkdtempSync(path.join(tmpdir(), "preflight-test-"))
  try {
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    writeFileSync(path.join(bin, "sysadminctl"), `#!/bin/bash\n${help}\n`)
    chmodSync(path.join(bin, "sysadminctl"), 0o755)
    const result = spawnSync(
      "ansible-playbook",
      ["--connection", "local", "--inventory", "localhost,", play],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
          ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
        },
      },
    )
    return {
      rc: result.status ?? -1,
      output: `${result.stdout}${result.stderr}`,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("preflight checks", () => {
  it("stops when sysadminctl offers no automatic login option", () => {
    const result = run("echo 'usage: sysadminctl -addUser'")
    expect(result.rc).not.toBe(0)
    expect(result.output).toMatch(/does not list -autologin/)
  })

  it("passes when sysadminctl lists the automatic login option", () => {
    const result = run("echo 'usage: sysadminctl -autologin set -userName'")
    expect(result.rc).toBe(0)
    expect(result.output).toMatch(/failed=0/)
  })
})
