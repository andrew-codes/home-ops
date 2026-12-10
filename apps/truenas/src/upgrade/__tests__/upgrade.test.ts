import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const playbookPath = path.join(__dirname, "..", "index.yml")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const pool = (name: string, overrides: Record<string, unknown> = {}) => ({
  name,
  status: "ONLINE",
  healthy: true,
  scan: { function: "SCRUB", state: "FINISHED" },
  ...overrides,
})

// A healthy 25.10.8 host that is offered 27.0.0. Each test overrides one reply.
const healthy: Record<string, unknown> = {
  "system.version": "TrueNAS-25.10.8",
  "update.status": { code: "NORMAL", status: {} },
  "update.available_versions": [
    { train: "TrueNAS-27.0", version: { version: "27.0.0" } },
  ],
  "pool.query": [pool("fast"), pool("tank")],
  "boot.get_state": { status: "ONLINE", healthy: true },
  "core.get_jobs": [],
  "alert.list": [],
  "vm.query": [],
}

type Result = { status: number | null; output: string; calls: string[] }

// Runs the play in check mode against a stand-in midclt that answers with the
// given replies and logs every call, so nothing touches a NAS. Needs
// ansible-playbook.
const runCheck = (
  replies: Record<string, unknown>,
  tasksFile?: string,
): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-upgrade-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const cases = Object.entries({ ...healthy, ...replies })
    .map(([method, reply]) => {
      const file = path.join(dir, `${method}.json`)
      // Like the real midclt: a string result prints raw, anything else as JSON.
      fs.writeFileSync(
        file,
        typeof reply === "string" ? `${reply}\n` : JSON.stringify(reply),
      )
      return `  ${method}) cat '${file}' ;;`
    })
    .join("\n")
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
echo "$*" >> '${log}'
case "$1" in
${cases}
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  let play = playbookPath
  if (tasksFile) {
    // Runs one task file on its own with the play's defaults, so the
    // post-checks can be tested without the reboot.
    play = path.join(dir, "tasks.yml")
    fs.writeFileSync(
      play,
      `---
- hosts: all
  gather_facts: no
  vars:
    truenas_upgrade_target_version: "27.0.0"
    truenas_upgrade_smb_shares: [isos]
    truenas_upgrade_pools: [fast, tank]
  tasks:
    - ansible.builtin.import_tasks: ${path.join(__dirname, "..", "tasks", tasksFile)}
`,
    )
  }
  const result = spawnSync(
    "ansible-playbook",
    [
      "--inventory",
      "localhost,",
      "-e",
      "ansible_connection=local truenas_upgrade_mode=check",
      play,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    },
  )
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : []
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
  }
}

describe("midclt output shapes", () => {
  it("reads a raw string version", () => {
    expect(runCheck({ "system.version": "TrueNAS-25.10.8" }).status).toBe(0)
  })

  it("also reads a JSON-quoted string version", () => {
    const result = runCheck({ "system.version": '"TrueNAS-25.10.8"' })
    expect(result.status).toBe(0)
  })
})

describe("upgrade pre-checks", () => {
  it("passes on a healthy 25.10.8 host offered 27.0.0, and writes nothing", () => {
    const result = runCheck({})
    expect(result.status).toBe(0)
    expect(result.output).toContain("Pre-checks passed")
    expect(result.output).toContain("Run with mode upgrade")
    expect(result.calls.every((call) => !/update\.run|reboot/.test(call))).toBe(
      true,
    )
  })

  it("does nothing when the host is already on the target", () => {
    const result = runCheck({ "system.version": "TrueNAS-27.0.0" })
    expect(result.status).toBe(0)
    expect(result.output).toContain("already there, nothing to do")
    expect(result.calls).toEqual(["system.version"])
  })

  it("fails when the host is older than 25.10.8", () => {
    const result = runCheck({ "system.version": "TrueNAS-25.10.7" })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("older than")
  })

  it("fails when the update service does not offer the target", () => {
    const result = runCheck({
      "update.available_versions": [
        { train: "TrueNAS-25.10", version: { version: "25.10.8" } },
      ],
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("offers")
  })

  it("fails while a pool is scrubbing", () => {
    const result = runCheck({
      "pool.query": [
        pool("fast"),
        pool("tank", { scan: { function: "SCRUB", state: "SCANNING" } }),
      ],
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("scanning")
  })

  it("passes when a pool has never been scanned", () => {
    const result = runCheck({
      "pool.query": [pool("fast", { scan: null }), pool("tank")],
    })
    expect(result.status).toBe(0)
  })

  it("fails when a pool is degraded", () => {
    const result = runCheck({
      "pool.query": [
        pool("fast"),
        pool("tank", { status: "DEGRADED", healthy: false }),
      ],
    })
    expect(result.status).not.toBe(0)
  })

  it("fails when a job such as a replication is running", () => {
    const result = runCheck({
      "core.get_jobs": [{ id: 1, method: "replication.run" }],
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("replication.run")
  })

  it("fails on a critical alert", () => {
    const result = runCheck({
      "alert.list": [{ level: "CRITICAL", formatted: "disk failing" }],
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("disk failing")
  })
})

describe("upgrade post-checks", () => {
  const upgraded = {
    "system.version": "TrueNAS-27.0.0",
    "sharing.smb.query": [{ name: "isos", enabled: true }],
    "service.query": [{ service: "cifs", state: "RUNNING" }],
    "boot.environment.query": [{ id: "27.0.0" }, { id: "25.10.8" }],
  }

  it("passes on 27.0.0 with healthy pools and the isos share up", () => {
    const result = runCheck(upgraded, "postcheck.yml")
    expect(result.status).toBe(0)
    expect(result.output).toContain("Now on TrueNAS-27.0.0")
  })

  it("fails when the host did not reach the target", () => {
    const result = runCheck(
      { ...upgraded, "system.version": "TrueNAS-25.10.8" },
      "postcheck.yml",
    )
    expect(result.status).not.toBe(0)
  })

  it("fails when SMB is not running", () => {
    const result = runCheck(
      { ...upgraded, "service.query": [{ service: "cifs", state: "STOPPED" }] },
      "postcheck.yml",
    )
    expect(result.status).not.toBe(0)
  })

  it("fails when the isos share is gone", () => {
    const result = runCheck(
      { ...upgraded, "sharing.smb.query": [] },
      "postcheck.yml",
    )
    expect(result.status).not.toBe(0)
  })
})
