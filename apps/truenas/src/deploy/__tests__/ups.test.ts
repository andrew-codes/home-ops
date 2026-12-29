import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { takeCall } from "../../../testing/take-call"

const deploy = path.join(__dirname, "..")
const repository = path.join(deploy, "..", "..", "..", "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Result = {
  status: number | null
  output: string
  calls: string[]
  // the arguments of every midclt the play started
  commandLines: string
  // contents of every file Ansible copied to the host, when run with staged
  staged: string[]
}

type Options = {
  // run through the staging connection, which keeps a copy of each file
  // Ansible copies to the host
  staged?: boolean
  // turn pipelining off for every task: an extra var outranks a task's vars
  unpipelined?: boolean
}

type Host = {
  config: Record<string, unknown>
  enable: boolean
  state: "RUNNING" | "STOPPED"
}

const wanted = {
  mode: "MASTER",
  identifier: "ups",
  description: "UPS of the home lab",
  driver: "usbhid-ups$CDP",
  port: "auto",
  monuser: "monuser",
  monpwd: "s3cret-pw",
  rmonitor: true,
  shutdown: "BATT",
  shutdowntimer: 30,
}

// Runs tasks/ups.yml against a stand-in midclt that prints the given UPS state
// and logs every call. It rejects any midclt flag the real one does not have.
// Needs ansible-playbook.
const runPlay = (host: Host, driver: string, options: Options = {}): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-ups-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const commandLines = path.join(dir, "command-lines.log")
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
[ "$1" = -j ] && { job=1; shift; }
case "$1" in -*) echo "midclt: unrecognized flag $1" >&2; exit 2 ;; esac
${takeCall(log, commandLines)}
case "$1" in
  ups.config) echo '${JSON.stringify(host.config)}' ;;
  service.query) echo '[{"service": "ups", "enable": ${host.enable}, "state": "${host.state}"}]' ;;
  ups.update|service.update) echo '{}' ;;
  service.control) [ -n "$job" ] || { echo "service.control needs -j" >&2; exit 1; }; echo 'true' ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const playbook = path.join(dir, "play.yml")
  fs.writeFileSync(
    playbook,
    `---
- hosts: localhost
  gather_facts: no
  connection: local
  vars_files:
    - ${path.join(deploy, "vars", "ups.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", "ups.yml")}
`,
  )
  const staged = path.join(dir, "staged")
  fs.mkdirSync(staged)
  const result = spawnSync(
    "ansible-playbook",
    [
      playbook,
      "-e",
      JSON.stringify({
        truenas_ups_driver: driver,
        ...(options.staged ? { ansible_connection: "staging" } : {}),
        ...(options.unpipelined ? { ansible_pipelining: false } : {}),
      }),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        TRUENAS_NUT_USER: "monuser",
        TRUENAS_NUT_PASSWORD: "s3cret-pw",
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
        ANSIBLE_CONNECTION_PLUGINS: path.join(
          repository,
          "packages",
          "ansible",
          "testing",
          "connection_plugins",
        ),
        STAGED_FILES: staged,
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
    commandLines: fs.existsSync(commandLines)
      ? fs.readFileSync(commandLines, "utf8")
      : "",
    staged: fs
      .readdirSync(staged)
      .map((name) => fs.readFileSync(path.join(staged, name), "utf8")),
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) => !/^(ups\.config|service\.query)/.test(call))

needsAnsible(describe)("ups tasks", () => {
  it("does nothing, and says so, while no driver is set", () => {
    const result = runPlay({ config: {}, enable: false, state: "STOPPED" }, "")

    expect(result.status).toBe(0)
    expect(result.calls).toEqual([])
    expect(result.output).toContain("ups: skipped")
  })

  it("sets up a UPS that is not configured, enables it and starts it", () => {
    const result = runPlay(
      {
        config: { ...wanted, driver: "", rmonitor: false, monpwd: "" },
        enable: false,
        state: "STOPPED",
      },
      wanted.driver,
    )

    expect(result.status).toBe(0)
    const [update, ...rest] = writes(result.calls)
    expect(update).toMatch(/^ups\.update /)
    const sent = JSON.parse(update.replace(/^ups\.update /, ""))
    expect(sent).toEqual({
      driver: wanted.driver,
      rmonitor: true,
      monpwd: wanted.monpwd,
    })
    expect(rest).toEqual([
      'service.update ups {"enable": true}',
      "service.control START ups {}",
    ])
    // The password never reaches the output or the process list of the NAS.
    expect(result.output).not.toContain(wanted.monpwd)
    expect(result.commandLines).toContain("ups.update")
    expect(result.commandLines).not.toContain(wanted.monpwd)
    expect(result.output).toContain(
      "ups: changed driver, monitor password, rmonitor, enabled at boot, started",
    )
  })

  it("changes nothing on a host that is already set up and running", () => {
    const result = runPlay(
      { config: wanted, enable: true, state: "RUNNING" },
      wanted.driver,
    )

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
    expect(result.output).toContain(
      "ups: changed nothing, already enabled at boot, already running",
    )
  })

  it("restarts a running service after a settings change", () => {
    const result = runPlay(
      {
        config: { ...wanted, shutdowntimer: 120 },
        enable: true,
        state: "RUNNING",
      },
      wanted.driver,
    )

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([
      'ups.update {"shutdowntimer": 30}',
      "service.control RESTART ups {}",
    ])
    expect(result.output).toContain(
      "ups: changed shutdowntimer, already enabled at boot, restarted",
    )
  })

  describe("a new monitor password", () => {
    const rotated: Host = {
      config: { ...wanted, monpwd: "0ld-pw" },
      enable: true,
      state: "RUNNING",
    }

    it("is reported as changed, with the restart, and is not printed", () => {
      const result = runPlay(rotated, wanted.driver)

      expect(result.status).toBe(0)
      expect(result.output).toContain(
        "ups: changed monitor password, already enabled at boot, restarted",
      )
      expect(result.output).not.toContain(wanted.monpwd)
      expect(result.output).not.toContain(rotated.config.monpwd)
    })

    // A deploy killed while Ansible stages a file leaves it on the computer
    // that ran it and on the NAS.
    it("stages no file that holds it", () => {
      const result = runPlay(rotated, wanted.driver, { staged: true })

      expect(result.status).toBe(0)
      expect(writes(result.calls)).toEqual([
        `ups.update {"monpwd": "${wanted.monpwd}"}`,
        "service.control RESTART ups {}",
      ])
      // The unpipelined read tasks stage their modules, so an empty list would
      // mean the staging connection never ran.
      expect(result.staged).not.toEqual([])
      result.staged.forEach((file) => expect(file).not.toContain(wanted.monpwd))
    })

    // Without this, a future Ansible that staged the arguments in another form
    // would let the test above pass with the update unpipelined.
    it("is found in a staged file when the update is not pipelined", () => {
      const result = runPlay(rotated, wanted.driver, {
        staged: true,
        unpipelined: true,
      })

      expect(result.status).toBe(0)
      expect(
        result.staged.filter((file) => file.includes(wanted.monpwd)),
      ).toHaveLength(1)
    })
  })
})
