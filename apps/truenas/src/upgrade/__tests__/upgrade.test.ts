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

// An update.available_versions entry in the shape the real middleware returns
// (seen on the NAS): the train beside a nested version object.
const offer = (train: string, version: string) => ({
  train,
  version: {
    version,
    manifest: { filename: `TrueNAS-${version}.update`, version, train },
    release_notes: null,
    release_notes_url: null,
  },
})
const offered27 = [
  offer("TrueNAS-27-RC", "27.0.0-RC.1"),
  offer("TrueNAS-26-BETA", "26.0.0-BETA.1"),
  offer("TrueNAS-26-BETA", "26.0.0-BETA.3"),
  offer("TrueNAS-27", "27.0.0"),
]
const generalOnly = [offer("TrueNAS-25.10", "25.10.8")]

// A healthy 25.10.8 host that is offered 27.0.0. Each test overrides one reply.
const healthy: Record<string, unknown> = {
  "system.version": "TrueNAS-25.10.8",
  "update.config": { id: 1, autocheck: true, profile: "EARLY_ADOPTER" },
  "update.status": {
    code: "NORMAL",
    status: {
      current_version: { train: "TrueNAS-SCALE-Goldeye", profile: "GENERAL" },
      new_version: offered27[3].version,
    },
    error: null,
    update_download_progress: null,
  },
  "update.available_versions": offered27,
  "pool.query": [pool("fast"), pool("tank")],
  "boot.get_state": { status: "ONLINE", healthy: true },
  "core.get_jobs": [],
  // The deploy play's health cron job, id 7, plus another cron job, id 9.
  "cronjob.query": [
    {
      id: 7,
      description: "Report ZFS pool and SMART health to VictoriaMetrics",
    },
    { id: 9, description: "Something else" },
  ],
  "alert.list": [],
  "vm.query": [],
}

type Options = {
  tasksFile?: string
  mode?: "check" | "upgrade" | "postcheck"
  // Ansible tags to run, to reach one task without its neighbours.
  tags?: string
  // Replies used once update.update has been called.
  afterSwitch?: Record<string, unknown>
}

type Result = {
  status: number | null
  output: string
  calls: string[]
  argv: string[]
}

// Runs the play in check mode against a stand-in midclt that answers with the
// given replies and logs every call, so nothing touches a NAS. Needs
// ansible-playbook.
const runCheck = (
  replies: Record<string, unknown>,
  options: Options | string = {},
): Result => {
  const {
    tasksFile,
    mode = "check",
    afterSwitch = {},
    tags,
  } = typeof options === "string" ? { tasksFile: options } : options
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-upgrade-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const write = (name: string, reply: unknown) => {
    const file = path.join(dir, name)
    // Like the real midclt (seen on the NAS: system.ready prints True): a
    // string prints raw, a boolean or null prints Python-style, a number as
    // is, and a list or object as JSON.
    const printed =
      typeof reply === "string"
        ? reply
        : reply === null
          ? "None"
          : typeof reply === "boolean"
            ? reply
              ? "True"
              : "False"
            : JSON.stringify(reply)
    fs.writeFileSync(file, `${printed}\n`)
    return file
  }
  const manifest = Object.entries({
    "update.update": { id: 1, autocheck: true, profile: "EARLY_ADOPTER" },
    "update.profile_choices": {
      GENERAL: { name: "General", available: true },
      EARLY_ADOPTER: { name: "Early Adopter", available: true },
    },
    "update.run": null,
    ...healthy,
    ...replies,
  }).map(([method, reply]) => ({
    method,
    file: write(`${method}.json`, reply),
    after:
      method in afterSwitch
        ? write(`${method}.after.json`, afterSwitch[method])
        : null,
  }))
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest))
  // The stand-in parses its arguments with the same argparse definitions as
  // the real midclt (truenas_api_client, 25.10 and 27.0), so an unknown flag
  // or a single-dash multi-letter flag such as -job fails here as it does on
  // the NAS (rc 2, "unrecognized arguments").
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/usr/bin/env python3
import argparse, json, os, sys
d = ${JSON.stringify(dir)}
p = argparse.ArgumentParser(prog="midclt")
for flags in (["-u", "--uri"], ["-U", "--username"], ["-P", "--password"], ["-K", "--api-key"]):
    p.add_argument(*flags)
p.add_argument("-t", "--timeout", type=int)
for flag in ("--insecure", "--no-channel-binding", "--plain"):
    p.add_argument(flag, action="store_true")
sub = p.add_subparsers(dest="name", metavar="<subcommand>")
c = sub.add_parser("call")
c.add_argument("-q", "--quiet", action="store_true")
c.add_argument("-j", "--job", action="store_true")
c.add_argument("-jp", "--job-print", choices=("progressbar", "description"), default="progressbar")
c.add_argument("method", nargs="+")
sub.add_parser("ping")
s = sub.add_parser("subscribe")
s.add_argument("event")
s.add_argument("-n", "--number", type=int)
s.add_argument("-t", "--timeout", type=int)
args = p.parse_args()
if args.name != "call":
    sys.exit(2)
method, params = args.method[0], args.method[1:]
with open(os.path.join(d, "calls.log"), "a") as f:
    f.write(" ".join([method] + params) + "\\n")
with open(os.path.join(d, "argv.log"), "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\\n")
manifest = {m["method"]: m for m in json.load(open(os.path.join(d, "manifest.json")))}
if method not in manifest:
    sys.stderr.write("unexpected midclt call: %s\\n" % method)
    sys.exit(1)
entry = manifest[method]
if method == "update.run":
    # Like the real middleware: train and version both set, and a pair that
    # update.available_versions actually offers.
    opts = json.loads(params[0]) if params else {}
    if (opts.get("train") is None) != (opts.get("version") is None):
        sys.stderr.write("[EFAULT] \`train\` and \`version\` must either both be \`null\` or both be non-\`null\`\\n")
        sys.exit(1)
    offered = json.load(open(manifest["update.available_versions"]["file"]))
    if opts.get("version") is not None and not any(
        o["train"] == opts["train"] and o["version"]["version"] == opts["version"] for o in offered
    ):
        sys.stderr.write("[EFAULT] %s is not offered on train %s\\n" % (opts["version"], opts["train"]))
        sys.exit(1)
if method == "update.update":
    open(os.path.join(d, "switched"), "w").close()
use = entry["after"] if entry["after"] and os.path.exists(os.path.join(d, "switched")) else entry["file"]
sys.stdout.write(open(use).read())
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
  vars_files:
    - ${path.join(__dirname, "..", "..", "vars", "health-cron.yml")}
  vars:
    truenas_upgrade_target_version: "27.0.0"
    truenas_upgrade_min_source_version: "25.10.8"
    truenas_upgrade_offered: ${JSON.stringify(offered27.filter((o) => o.version.version === "27.0.0"))}
    truenas_upgrade_update_profile: EARLY_ADOPTER
    truenas_upgrade_catalog_retries: 3
    truenas_upgrade_catalog_delay: 0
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
      `ansible_connection=local truenas_upgrade_mode=${mode}`,
      "-e",
      JSON.stringify({
        truenas_upgrade_catalog_retries: 3,
        truenas_upgrade_catalog_delay: 0,
      }),
      ...(tags ? ["--tags", tags] : []),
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
  const lines = (file: string) =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []
  const calls = lines(log)
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
    argv: lines(path.join(dir, "argv.log")),
  }
}

describe("midclt invocations", () => {
  // Failed on the NAS with "unrecognized arguments: -ob" while the play
  // passed -job, which argparse reads as -j -o -b.
  it("runs update.run with --job before the method, which midclt accepts", () => {
    const result = runCheck(
      {},
      { tasksFile: "run.yml", mode: "upgrade", tags: "apply" },
    )
    expect(result.status).toBe(0)
    expect(result.argv).toEqual([
      'call --job --job-print description update.run {"train": "TrueNAS-27", "version": "27.0.0", "reboot": false}',
    ])
  })

  const full = { mode: "upgrade", tags: "precheck,apply" } as const

  it("derives the train from the exactly matching offered entry", () => {
    const result = runCheck(
      {
        "update.available_versions": [
          offer("TrueNAS-27-RC", "27.0.0-RC.1"),
          offer("TrueNAS-27-moved", "27.0.0"),
        ],
      },
      full,
    )
    expect(result.status).toBe(0)
    expect(result.argv.filter((a) => a.includes("update.run"))).toEqual([
      'call --job --job-print description update.run {"train": "TrueNAS-27-moved", "version": "27.0.0", "reboot": false}',
    ])
  })

  it("never matches an RC or BETA of the target", () => {
    const result = runCheck(
      {
        "update.available_versions": [
          offer("TrueNAS-27-RC", "27.0.0-RC.1"),
          offer("TrueNAS-26-BETA", "26.0.0-BETA.3"),
        ],
      },
      full,
    )
    expect(result.status).not.toBe(0)
    expect(result.calls.some((c) => /^update\.run/.test(c))).toBe(false)
  })
})

describe("reboot readiness test", () => {
  // Runs the reboot task's test_command, read from run.yml, in a shell with the
  // stand-in midclt, so a wrong comparison fails here instead of hanging the
  // reboot wait on the NAS.
  const readyExit = (reply: unknown, fail = false): number | null => {
    const text = fs.readFileSync(
      path.join(__dirname, "..", "tasks", "run.yml"),
      "utf8",
    )
    const match = text.match(/test_command: \|-\n((?: {6}.*\n?)+)/)
    expect(match).not.toBeNull()
    const command = (match as RegExpMatchArray)[1]
      .split("\n")
      .map((line) => line.replace(/^ {6}/, ""))
      .join("\n")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-ready-"))
    tmpDirs.push(dir)
    const printed =
      typeof reply === "boolean" ? (reply ? "True" : "False") : String(reply)
    fs.writeFileSync(
      path.join(dir, "midclt"),
      fail
        ? "#!/bin/sh\necho boom >&2\nexit 1\n"
        : `#!/bin/sh\nprintf '%s\\n' '${printed}'\n`,
      { mode: 0o755 },
    )
    return spawnSync("sh", ["-c", command], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    }).status
  }

  it("succeeds on the Python-style True the NAS prints", () => {
    expect(readyExit(true)).toBe(0)
  })
  it("succeeds on lower case true", () => {
    expect(readyExit("true")).toBe(0)
  })
  it("fails on False, false and empty output", () => {
    expect(readyExit(false)).not.toBe(0)
    expect(readyExit("false")).not.toBe(0)
    expect(readyExit("")).not.toBe(0)
  })
  it("fails when midclt errors", () => {
    expect(readyExit("", true)).not.toBe(0)
  })
})

describe("midclt output shapes", () => {
  it("prints null as None and booleans as True and False, like the real tool", () => {
    const result = runCheck(
      { "system.ready": true },
      { tasksFile: "run.yml", mode: "upgrade", tags: "apply" },
    )
    expect(result.status).toBe(0)
  })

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
      "update.available_versions": [offer("TrueNAS-25.10", "25.10.8")],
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

  // core.get_jobs reports each cron run as method cronjob.run with the cron
  // job's id as the first argument (cronjob.run(id, skip_disabled)). The shape
  // follows the API reference and was not read from the host.
  const cronRun = (id: number) => ({
    id: 100 + id,
    method: "cronjob.run",
    arguments: [id, false],
    state: "RUNNING",
  })

  it("passes when only the health cron job is running", () => {
    const result = runCheck({ "core.get_jobs": [cronRun(7)] })
    expect(result.status).toBe(0)
  })

  it("fails when another cron job is running", () => {
    const result = runCheck({ "core.get_jobs": [cronRun(9)] })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("cronjob.run")
  })

  it("fails, without a templating error, when a cron run has no arguments", () => {
    const result = runCheck({
      "core.get_jobs": [
        { id: 1, method: "cronjob.run" },
        { id: 2, method: "cronjob.run", arguments: [] },
      ],
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Jobs are running")
    expect(result.output).not.toContain("Error rendering template")
  })

  it("fails when another job runs next to the health cron job", () => {
    const result = runCheck({
      "core.get_jobs": [
        cronRun(7),
        { id: 2, method: "replication.run", arguments: [3] },
      ],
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

describe("update profile", () => {
  const general = { id: 1, autocheck: true, profile: "GENERAL" }
  // The real host output from the first dry run.
  const onGeneral = {
    "update.config": general,
    "update.available_versions": [],
  }
  const wrote = (calls: string[]) =>
    calls.filter((c) => /^update\.update/.test(c))

  it("check mode reports the switch, writes nothing and does not fail", () => {
    const result = runCheck(onGeneral, { tasksFile: "precheck.yml" })
    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run")
    expect(result.output).toContain("would switch it to EARLY_ADOPTER")
    expect(wrote(result.calls)).toEqual([])
  })

  it("check mode in the full play does not fail for the profile alone", () => {
    const result = runCheck(onGeneral)
    expect(result.status).toBe(0)
    expect(wrote(result.calls)).toEqual([])
  })

  it("check mode still fails when the wanted profile is not selectable", () => {
    const result = runCheck(
      {
        ...onGeneral,
        "update.profile_choices": {
          GENERAL: { name: "General", available: true },
        },
      },
      { tasksFile: "precheck.yml" },
    )
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("not a selectable choice")
  })

  it("check mode still fails other checks while the profile is pending", () => {
    const result = runCheck(
      { ...onGeneral, "alert.list": [{ level: "CRITICAL", formatted: "x" }] },
      { tasksFile: "precheck.yml" },
    )
    expect(result.status).not.toBe(0)
  })

  const upgrade = { mode: "upgrade", tags: "precheck,profile" } as const

  it("upgrade mode switches the profile and then sees 27.0.0 offered", () => {
    const result = runCheck(onGeneral, {
      ...upgrade,
      afterSwitch: { "update.available_versions": offered27 },
    })
    expect(result.status).toBe(0)
    expect(wrote(result.calls)).toEqual([
      'update.update {"profile": "EARLY_ADOPTER"}',
    ])
  })

  it("upgrade mode does not switch the profile when a later pre-check fails", () => {
    const result = runCheck(
      { ...onGeneral, "alert.list": [{ level: "CRITICAL", formatted: "x" }] },
      { ...upgrade, afterSwitch: { "update.available_versions": offered27 } },
    )
    expect(result.status).not.toBe(0)
    expect(wrote(result.calls)).toEqual([])
  })

  it("upgrade mode fails when the target is still not offered after the switch", () => {
    const result = runCheck(
      { ...onGeneral, "update.available_versions": generalOnly },
      upgrade,
    )
    expect(result.status).not.toBe(0)
    expect(wrote(result.calls)).toHaveLength(1)
  })

  it("leaves the profile alone when already on the wanted one", () => {
    const result = runCheck(
      { "update.config": { ...general, profile: "EARLY_ADOPTER" } },
      upgrade,
    )
    expect(result.status).toBe(0)
    expect(wrote(result.calls)).toEqual([])
  })

  it("fails on the wanted profile when it is not offered the target", () => {
    const result = runCheck(
      {
        "update.config": { ...general, profile: "EARLY_ADOPTER" },
        "update.available_versions": generalOnly,
      },
      upgrade,
    )
    expect(result.status).not.toBe(0)
    expect(wrote(result.calls)).toEqual([])
  })

  it("does not switch when the target is already offered on another profile", () => {
    const result = runCheck(
      { "update.config": general, "update.available_versions": offered27 },
      upgrade,
    )
    expect(result.status).toBe(0)
    expect(wrote(result.calls)).toEqual([])
  })
})

describe("postcheck mode", () => {
  const upgraded = {
    "system.version": "TrueNAS-27.0.0",
    "sharing.smb.query": [{ name: "isos", enabled: true }],
    "service.query": [{ service: "cifs", state: "RUNNING" }],
    "boot.environment.query": [{ id: "27.0.0" }],
  }

  it("runs only the read-only post-checks", () => {
    const result = runCheck(upgraded, { mode: "postcheck" })
    expect(result.status).toBe(0)
    expect(result.output).toContain("Now on TrueNAS-27.0.0")
    expect(
      result.calls.some((c) => /update\.|reboot|cronjob|alert/.test(c)),
    ).toBe(false)
  })

  it("fails when the host is not on the target", () => {
    const result = runCheck(
      { ...upgraded, "system.version": "TrueNAS-25.10.8" },
      { mode: "postcheck" },
    )
    expect(result.status).not.toBe(0)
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
