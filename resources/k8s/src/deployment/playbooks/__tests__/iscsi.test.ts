import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { ChildProcess, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { parse, parseAllDocuments } from "yaml"

const playbooks = path.join(__dirname, "..")
const deployment = path.join(playbooks, "..")
const repo = path.join(deployment, "..", "..", "..", "..")
const tmpDirs: string[] = []

type Task = { name: string; when?: string; [module: string]: unknown }

const readYaml = <T>(file: string): T =>
  parse(fs.readFileSync(file, "utf8")) as T

const vars = readYaml<{
  iscsi_initiator_name: string
  iscsi_replacement_timeout: number
  iscsi_command_timeout: number
}>(path.join(deployment, "vars", "iscsi.yml"))
const iqn = vars.iscsi_initiator_name
const timeout = vars.iscsi_replacement_timeout
const timeoutKey = "node.session.timeo.replacement_timeout"
const commandTimeout = vars.iscsi_command_timeout

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-iscsi-"))
  tmpDirs.push(dir)
  return dir
}

// One iSCSI disk as sysfs shows it: session<n>/device/target<h>:0:0/<h>:0:0:0/timeout.
const writeDisk = (sysfs: string, n: number, value: string): string => {
  const dir = path.join(
    sysfs,
    `session${n}`,
    "device",
    `target${n}:0:0`,
    `${n}:0:0:0`,
  )
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "timeout")
  fs.writeFileSync(file, `${value}\n`)
  return file
}

// The rule as the node gets it, so the verify tests read the real text.
const udevRule = (): string => {
  const tasks = readYaml<Task[]>(
    path.join(deployment, "tasks", "iscsi-initiator.yml"),
  )
  const task = tasks.find(
    (t) => t.name === "Set the command timeout of new iSCSI disks",
  )
  const { content } = task!["ansible.builtin.copy"] as { content: string }
  return content.replace("{{ iscsi_command_timeout }}", String(commandTimeout))
}

const findValues = (node: unknown, key: string): unknown[] => {
  if (Array.isArray(node)) return node.flatMap((n) => findValues(n, key))
  if (node && typeof node === "object")
    return Object.entries(node).flatMap(([k, v]) =>
      k === key ? [v] : findValues(v, key),
    )
  return []
}

describe("the initiator name", () => {
  it("is the one the TrueNAS CSI StorageClass allows", () => {
    // The two cannot share a file: one is an Ansible vars file and the other
    // a Helm value. A rebuilt VM must get back the IQN the StorageClass allows.
    const docs = parseAllDocuments(
      fs.readFileSync(
        path.join(
          repo,
          "infrastructure",
          "base",
          "truenas-csi",
          "helm-release.yaml",
        ),
        "utf8",
      ),
    ).map((d) => d.toJS())
    expect(findValues(docs, "iscsi.initiators")).toEqual([iqn])
  })
})

describe("iscsi-initiator.yml", () => {
  const tasks = readYaml<Task[]>(
    path.join(deployment, "tasks", "iscsi-initiator.yml"),
  )
  const find = (name: string) => {
    const found = tasks.find((t) => t.name === name)
    if (!found) throw new Error(`no task named "${name}"`)
    return found
  }

  // Runs the real initiator-name task and a restart task with the real
  // `when`, with systemctl swapped for a logging stand-in, against a scratch
  // file. The apt and systemd modules never touch the host running the test.
  const apply = (dir: string): string[] => {
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(
      path.join(bin, "systemctl"),
      '#!/bin/sh\necho "systemctl $@" >> "$STANDIN_LOG"\n',
      { mode: 0o755 },
    )
    const write = find("Set the iSCSI initiator name")
    const restart = find("Restart iscsid after the initiator name changed")
    const play = [
      {
        hosts: "localhost",
        connection: "local",
        gather_facts: false,
        vars_files: [path.join(deployment, "vars", "iscsi.yml")],
        vars: { iscsi_initiator_file: path.join(dir, "initiatorname.iscsi") },
        tasks: [
          write,
          {
            name: restart.name,
            command: "systemctl restart iscsid",
            when: restart.when,
          },
        ],
      },
    ]
    const file = path.join(dir, "play.yml")
    fs.writeFileSync(file, JSON.stringify(play))
    const log = path.join(dir, "calls.log")
    const result = spawnSync("ansible-playbook", ["-i", "localhost,", file], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_LOCALHOST_WARNING: "false",
        ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        STANDIN_LOG: log,
      },
    })
    expect(result.status).toBe(0)
    return fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").trim().split("\n")
      : []
  }

  needsAnsible(it)(
    "writes the name and restarts iscsid once, then changes nothing",
    () => {
      const dir = scratch()
      const nameFile = path.join(dir, "initiatorname.iscsi")
      fs.writeFileSync(
        nameFile,
        "## stock\nInitiatorName=iqn.1993-08.org.debian:01:random\n",
      )

      expect(apply(dir)).toEqual(["systemctl restart iscsid"])
      expect(fs.readFileSync(nameFile, "utf8")).toBe(`InitiatorName=${iqn}\n`)

      // A second run finds the name in place: no write, no restart.
      fs.rmSync(path.join(dir, "calls.log"))
      expect(apply(dir)).toEqual([])
      expect(fs.readFileSync(nameFile, "utf8")).toBe(`InitiatorName=${iqn}\n`)
    },
  )

  it("loads iscsi_tcp at boot from /etc/modules-load.d", () => {
    const task = find(
      "Load the iSCSI TCP kernel module on boot",
    ) as unknown as {
      "ansible.builtin.copy": { dest: string; content: string }
    }
    expect(task["ansible.builtin.copy"].dest).toMatch(
      /^\/etc\/modules-load\.d\/.+\.conf$/,
    )
    expect(task["ansible.builtin.copy"].content).toBe("iscsi_tcp\n")
  })

  describe("the replacement timeout", () => {
    // Runs the real tasks against a scratch iscsid.conf and sysfs tree, with
    // iscsiadm swapped for a logging stand-in.
    const applyTimeout = (dir: string, iscsiadmRc = 0) => {
      const bin = path.join(dir, "bin")
      fs.mkdirSync(bin, { recursive: true })
      const log = path.join(dir, "iscsiadm.log")
      fs.writeFileSync(
        path.join(bin, "iscsiadm"),
        `#!/bin/sh\necho "iscsiadm $@" >> "${log}"\nexit ${iscsiadmRc}\n`,
        { mode: 0o755 },
      )
      const play = [
        {
          hosts: "localhost",
          connection: "local",
          gather_facts: false,
          vars_files: [path.join(deployment, "vars", "iscsi.yml")],
          vars: {
            iscsi_conf_file: path.join(dir, "iscsid.conf"),
            iscsi_session_sysfs: path.join(dir, "sysfs"),
          },
          tasks: [
            find("Raise the iSCSI session replacement timeout"),
            find(
              "Apply the replacement timeout to existing node records and live sessions",
            ),
          ],
        },
      ]
      const file = path.join(dir, "play.yml")
      fs.writeFileSync(file, JSON.stringify(play))
      const result = spawnSync("ansible-playbook", ["-i", "localhost,", file], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCALHOST_WARNING: "false",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        },
      })
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        calls: fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").trim().split("\n")
          : [],
      }
    }

    it("is long enough to outlast a TrueNAS reboot", () => {
      expect(timeout).toBeGreaterThan(120)
    })

    needsAnsible(it)(
      "replaces the stock line once and leaves the rest of the file",
      () => {
        const dir = scratch()
        const conf = path.join(dir, "iscsid.conf")
        fs.writeFileSync(
          conf,
          `startup = automatic\n# ${timeoutKey} = 120\nnode.session.timeo.noop_out_interval = 5\n`,
        )
        expect(applyTimeout(dir).status).toBe(0)
        const after = fs.readFileSync(conf, "utf8")
        expect(after).toBe(
          `startup = automatic\n${timeoutKey} = ${timeout}\nnode.session.timeo.noop_out_interval = 5\n`,
        )
        // A second run changes nothing.
        expect(applyTimeout(dir).status).toBe(0)
        expect(fs.readFileSync(conf, "utf8")).toBe(after)
      },
    )

    needsAnsible(it)("replaces an active line that holds another value", () => {
      const dir = scratch()
      const conf = path.join(dir, "iscsid.conf")
      fs.writeFileSync(conf, `${timeoutKey} = 120\n`)
      expect(applyTimeout(dir).status).toBe(0)
      expect(fs.readFileSync(conf, "utf8")).toBe(`${timeoutKey} = ${timeout}\n`)
    })

    needsAnsible(it)("updates the node records and the live sessions", () => {
      const dir = scratch()
      fs.writeFileSync(path.join(dir, "iscsid.conf"), "")
      for (const n of ["session1", "session2"]) {
        fs.mkdirSync(path.join(dir, "sysfs", n), { recursive: true })
        fs.writeFileSync(path.join(dir, "sysfs", n, "recovery_tmo"), "120\n")
      }
      const run = applyTimeout(dir)
      expect(run.status).toBe(0)
      expect(run.calls).toEqual([
        `iscsiadm -m node -o update -n ${timeoutKey} -v ${timeout}`,
      ])
      for (const n of ["session1", "session2"]) {
        expect(
          fs.readFileSync(path.join(dir, "sysfs", n, "recovery_tmo"), "utf8"),
        ).toBe(`${timeout}\n`)
      }
    })

    needsAnsible(it)(
      "does nothing more when no node record or session exists",
      () => {
        const dir = scratch()
        // iscsiadm exits 21 when it finds no records.
        fs.writeFileSync(path.join(dir, "iscsid.conf"), "")
        expect(applyTimeout(dir, 21).status).toBe(0)
      },
    )

    needsAnsible(it)("fails on any other iscsiadm error", () => {
      const dir = scratch()
      fs.writeFileSync(path.join(dir, "iscsid.conf"), "")
      expect(applyTimeout(dir, 1).status).not.toBe(0)
    })
  })

  describe("the command timeout", () => {
    // Runs the real tasks against a scratch rule file and sysfs tree, with
    // udevadm swapped for a logging stand-in.
    const applyCommandTimeout = (dir: string) => {
      const bin = path.join(dir, "bin")
      fs.mkdirSync(bin, { recursive: true })
      const log = path.join(dir, "udevadm.log")
      fs.writeFileSync(
        path.join(bin, "udevadm"),
        `#!/bin/sh\necho "udevadm $@" >> "${log}"\n`,
        { mode: 0o755 },
      )
      const {
        owner: _owner,
        group: _group,
        ...copy
      } = find("Set the command timeout of new iSCSI disks")[
        "ansible.builtin.copy"
      ] as Record<string, string>
      const play = [
        {
          hosts: "localhost",
          connection: "local",
          gather_facts: false,
          vars_files: [path.join(deployment, "vars", "iscsi.yml")],
          vars: {
            iscsi_udev_rule_file: path.join(dir, "iscsi.rules"),
            iscsi_session_sysfs: path.join(dir, "sysfs"),
          },
          tasks: [
            {
              ...find("Set the command timeout of new iSCSI disks"),
              // The host running the test may not be root.
              "ansible.builtin.copy": copy,
            },
            find("Reload the udev rules after the command timeout changed"),
            find("Apply the command timeout to the attached iSCSI disks"),
          ],
        },
      ]
      const file = path.join(dir, "play.yml")
      fs.writeFileSync(file, JSON.stringify(play))
      const result = spawnSync("ansible-playbook", ["-i", "localhost,", file], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCALHOST_WARNING: "false",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        },
      })
      return {
        status: result.status,
        calls: fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").trim().split("\n")
          : [],
      }
    }

    it("lets a held command outlive the replacement timeout", () => {
      // The kernel gives a command six times its timeout: the first try and
      // five retries. The minute covers noticing the drop and logging in again.
      expect(6 * commandTimeout).toBeGreaterThanOrEqual(timeout + 60)
    })

    needsAnsible(it)(
      "sets every attached disk and reloads udev only when the rule changed",
      () => {
        const dir = scratch()
        const disks = [1, 2].map((n) =>
          writeDisk(path.join(dir, "sysfs"), n, "30"),
        )
        expect(applyCommandTimeout(dir)).toEqual({
          status: 0,
          calls: ["udevadm control --reload"],
        })
        for (const disk of disks) {
          expect(fs.readFileSync(disk, "utf8")).toBe(`${commandTimeout}\n`)
        }
        // The same one call after a second run: no reload without a change.
        expect(applyCommandTimeout(dir)).toEqual({
          status: 0,
          calls: ["udevadm control --reload"],
        })
      },
    )

    needsAnsible(it)("does nothing more when no disk is attached", () => {
      expect(applyCommandTimeout(scratch()).status).toBe(0)
    })
  })

  it.each(["iscsi.yml", "prepare.yml"])("is imported by %s", (playbook) => {
    const plays = readYaml<{ tasks: Task[] }[]>(path.join(playbooks, playbook))
    const imports = plays
      .flatMap((p) => p.tasks)
      .filter((t) => t["ansible.builtin.import_tasks"])
    expect(imports.map((t) => t["ansible.builtin.import_tasks"])).toContain(
      "../tasks/iscsi-initiator.yml",
    )
  })
})

// Runs until the test file ends, and keeps both of its ports until then.
let server: ChildProcess | undefined
afterAll(() => {
  server?.kill()
})

needsAnsible(describe)("verify-iscsi.yml", () => {
  let port: number
  let closedPort = 0

  beforeAll(async () => {
    // One listening port stands in for both TrueNAS ports. A port that stays bound
    // but never listens stands in for an unreachable one: once closed, it could go
    // to another program, which may listen on it.
    const holder = spawn("python3", [
      "-c",
      [
        "import socket,sys",
        "a=socket.socket();a.bind(('127.0.0.1',0));a.listen()",
        "b=socket.socket();b.bind(('127.0.0.1',0));closed=b.getsockname()[1]",
        "print(a.getsockname()[1],closed,flush=True)",
        "sys.stdin.read()",
      ].join(";"),
    ])
    server = holder
    const [ports] = await Promise.race([
      once(holder, "close").then(([code]) => {
        throw new Error(`python3 ended with ${code} before it named its ports`)
      }),
      once(createInterface({ input: holder.stdout }), "line"),
    ])
    ;[port, closedPort] = ports.split(" ").map(Number)
  })

  type Options = {
    tools?: string[]
    active?: boolean
    modules?: string
    name?: string | null
    apiPort?: () => number
    conf?: string | null
    sessions?: string[]
    rule?: string | null
    disks?: string[]
    vars?: Record<string, string>
  }

  const verify = (options: Options = {}) => {
    const dir = scratch()
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin)
    const tools = options.tools ?? ["iscsiadm", "iscsid"]
    // A tool that is not installed must fail even on a host that has the real
    // one on PATH (a CI runner with open-iscsi), so a missing tool is a
    // stand-in that exits like a shell's "command not found".
    for (const tool of ["iscsiadm", "iscsid"]) {
      const body = tools.includes(tool) ? "exit 0" : "exit 127"
      fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${body}\n`, {
        mode: 0o755,
      })
    }
    fs.writeFileSync(
      path.join(bin, "systemctl"),
      `#!/bin/sh\n[ "$STANDIN_ACTIVE" = 1 ]\n`,
      { mode: 0o755 },
    )
    const modules = path.join(dir, "modules")
    fs.writeFileSync(
      modules,
      options.modules ??
        "iscsi_tcp 28672 0 - Live 0x0\nlibiscsi 77824 1 iscsi_tcp - Live 0x0\n",
    )
    const nameFile = path.join(dir, "initiatorname.iscsi")
    if (options.name !== null) {
      fs.writeFileSync(
        nameFile,
        `## comment\nInitiatorName=${options.name ?? iqn}\n`,
      )
    }
    const confFile = path.join(dir, "iscsid.conf")
    if (options.conf !== null) {
      fs.writeFileSync(
        confFile,
        options.conf ?? `startup = automatic\n${timeoutKey} = ${timeout}\n`,
      )
    }
    const sysfs = path.join(dir, "sysfs")
    fs.mkdirSync(sysfs)
    ;(options.sessions ?? []).forEach((value, i) => {
      fs.mkdirSync(path.join(sysfs, `session${i + 1}`))
      fs.writeFileSync(
        path.join(sysfs, `session${i + 1}`, "recovery_tmo"),
        `${value}\n`,
      )
    })
    ;(options.disks ?? []).forEach((value, i) => writeDisk(sysfs, i + 1, value))
    const ruleFile = path.join(dir, "iscsi.rules")
    if (options.rule !== null) {
      fs.writeFileSync(ruleFile, options.rule ?? udevRule())
    }
    const extra: Record<string, string> = {
      truenasIp: "127.0.0.1",
      ansible_connection: "local",
      ansible_become: "false",
      iscsi_initiator_file: nameFile,
      iscsi_conf_file: confFile,
      iscsi_session_sysfs: sysfs,
      iscsi_udev_rule_file: ruleFile,
      proc_modules_file: modules,
      truenas_iscsi_port: String(port),
      truenas_api_port: String(options.apiPort ? options.apiPort() : port),
      connect_timeout: "1",
      ...options.vars,
    }
    const before = fs.readFileSync(nameFile, { flag: "a+" }).toString()
    const result = spawnSync(
      "ansible-playbook",
      [
        "-i",
        "localhost,",
        path.join(playbooks, "verify-iscsi.yml"),
        ...Object.entries(extra).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCALHOST_WARNING: "false",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
          STANDIN_ACTIVE: options.active === false ? "0" : "1",
        },
      },
    )
    const output = `${result.stdout}${result.stderr}`
    return {
      status: result.status,
      output,
      nameFileUnchanged:
        options.name === null || fs.readFileSync(nameFile, "utf8") === before,
    }
  }

  it("reports PASS for every item and exits 0 when the node is ready", () => {
    const run = verify({
      sessions: [String(timeout), String(timeout)],
      disks: [String(commandTimeout), String(commandTimeout)],
    })
    expect(run.status).toBe(0)
    expect(run.output.match(/PASS - /g)).toHaveLength(11)
    expect(run.output).not.toContain("FAIL - ")
    expect(run.nameFileUnchanged).toBe(true)
  })

  it.each([
    [
      "iscsiadm is missing",
      { tools: ["iscsid"] },
      "FAIL - iscsiadm is installed",
    ],
    [
      "iscsid is missing",
      { tools: ["iscsiadm"] },
      "FAIL - iscsid is installed",
    ],
    ["iscsid is not running", { active: false }, "FAIL - iscsid is running"],
    [
      "iscsi_tcp is not loaded",
      { modules: "libiscsi 77824 0 - Live 0x0\n" },
      "FAIL - iscsi_tcp kernel module is loaded",
    ],
    [
      "the initiator name differs",
      { name: "iqn.1993-08.org.debian:01:random" },
      "FAIL - initiator name is",
    ],
    [
      "the initiator file is missing",
      { name: null },
      "FAIL - initiator name is",
    ],
    [
      "TCP 443 is unreachable",
      { apiPort: () => closedPort },
      "on 127.0.0.1 is reachable",
    ],
    [
      "iscsid.conf keeps the stock timeout",
      { conf: `# ${timeoutKey} = 120\n` },
      "FAIL - iscsid.conf sets node.session.timeo.replacement_timeout",
    ],
    [
      "iscsid.conf holds another timeout",
      { conf: `${timeoutKey} = 120\n` },
      "FAIL - iscsid.conf sets node.session.timeo.replacement_timeout",
    ],
    [
      "iscsid.conf is missing",
      { conf: null },
      "FAIL - iscsid.conf sets node.session.timeo.replacement_timeout",
    ],
    [
      "a live session still has the stock timeout",
      { sessions: [String(timeout), "120"] },
      "FAIL - live sessions use a replacement timeout",
    ],
    [
      "the udev rule is missing",
      { rule: null },
      `command timeout of ${commandTimeout} (found: none)`,
    ],
    [
      "the udev rule holds another command timeout",
      { rule: 'ACTION=="add|change", ATTR{timeout}="30"\n' },
      `command timeout of ${commandTimeout} (found: 30)`,
    ],
    [
      "an attached disk still has the stock command timeout",
      { disks: [String(commandTimeout), "30"] },
      `attached iSCSI disks use a command timeout of ${commandTimeout}`,
    ],
  ] as [string, Options, string][])(
    "fails with one FAIL line when %s",
    (_name, options, expected) => {
      const run = verify(options)
      expect(run.status).not.toBe(0)
      expect(run.output).toContain(expected)
      expect(run.output.match(/FAIL - /g)).toHaveLength(1)
      expect(run.output.match(/PASS - /g)).toHaveLength(10)
    },
  )

  it("stops when the TrueNAS address is not passed", () => {
    const run = verify({ vars: { truenasIp: "" } })
    expect(run.status).not.toBe(0)
    expect(run.output).toContain("truenasIp is not set")
  })
})

describe("the iscsi-lock-cleaner DaemonSet", () => {
  // Intent (HOO-239): a lock 60 seconds old or younger is never removed, and an
  // older one is. The age comes from ctime, which linking sets and mtime does not.
  const manifest = readYaml<{
    spec: { template: { spec: { containers: { command: string[] }[] } } }
  }>(
    path.join(
      repo,
      "infrastructure",
      "base",
      "truenas-csi",
      "iscsi-lock-cleaner.yaml",
    ),
  )
  const script = manifest.spec.template.spec.containers[0].command[2]

  // Takes the lock as open-iscsi does: a file made long ago, hard-linked to
  // lock.write. The link sets the ctime of lock.write to now and leaves its mtime
  // an hour back, so a script reading mtime sees an old lock.
  const takeLock = (dir: string): { lock: string; ctime: number } => {
    const base = path.join(dir, "lock")
    const lock = path.join(dir, "lock.write")
    fs.writeFileSync(base, "")
    const anHourAgo = new Date(Date.now() - 3600 * 1000)
    fs.utimesSync(base, anHourAgo, anHourAgo)
    fs.linkSync(base, lock)
    return { lock, ctime: Math.floor(fs.statSync(lock).ctimeMs / 1000) }
  }

  // Stand-ins on PATH, as the other tests here do for systemctl and iscsiadm:
  // date answers the clock as ctime plus the age under test, and sleep records
  // that the loop reached it and then ends the script.
  const run = (lock: string, now: number | null) => {
    const bin = scratch()
    const slept = path.join(bin, "slept")
    // The script is written for busybox: `stat -c %Z` and `date -u -d @N`. macOS
    // has the BSD tools, which take -f %c and -r N for the same two things, so on
    // macOS these two calls are translated and everything else goes through. The
    // shims call the system's tools by path: a GNU stat or date earlier on PATH
    // would reject the BSD flags.
    const bsd = os.platform() === "darwin"
    fs.writeFileSync(
      path.join(bin, "date"),
      `#!/bin/sh\nif [ "$1" = "+%s" ]; then echo ${now}; exit 0; fi\n${
        bsd
          ? 'if [ "$1" = -u ] && [ "$2" = -d ]; then at=$3; shift 3; set -- -u -r "${at#@}" "$@"; fi\n'
          : ""
      }PATH="${process.env.PATH}" exec ${bsd ? "/bin/date" : "date"} "$@"\n`,
      { mode: 0o755 },
    )
    if (bsd) {
      fs.writeFileSync(
        path.join(bin, "stat"),
        `#!/bin/sh\nif [ "$1" = -c ] && [ "$2" = %Z ]; then shift 2; set -- -f %c "$@"; fi\nexec /usr/bin/stat "$@"\n`,
        { mode: 0o755 },
      )
    }
    fs.writeFileSync(
      path.join(bin, "sleep"),
      `#!/bin/sh\necho "$@" > ${slept}\nkill $PPID\n`,
      { mode: 0o755 },
    )
    const result = spawnSync("sh", ["-c", script], {
      env: { PATH: `${bin}:${process.env.PATH}`, LOCK_FILE: lock },
      encoding: "utf8",
      timeout: 10000,
    })
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      sleptFor: fs.existsSync(slept)
        ? fs.readFileSync(slept, "utf8").trim()
        : null,
    }
  }

  it.each(Array.from({ length: 61 }, (_, age) => age))(
    "keeps a lock %i seconds old",
    (age) => {
      const { lock, ctime } = takeLock(scratch())
      const out = run(lock, ctime + age)
      expect(out.stderr).toBe("")
      expect(out.sleptFor).toBe("10")
      expect(out.stdout).toBe("")
      expect(fs.existsSync(lock)).toBe(true)
    },
  )

  it.each(Array.from({ length: 60 }, (_, i) => i + 61))(
    "removes a lock %i seconds old and says when it was taken",
    (age) => {
      const { lock, ctime } = takeLock(scratch())
      const out = run(lock, ctime + age)
      const taken = new Date(ctime * 1000).toISOString().replace(".000Z", "Z")
      expect(out.stderr).toBe("")
      expect(out.sleptFor).toBe("10")
      expect(out.stdout).toBe(
        `removed ${lock}, taken ${taken} and never released\n`,
      )
      expect(fs.existsSync(lock)).toBe(false)
    },
  )

  it("does nothing when there is no lock", () => {
    const out = run(path.join(scratch(), "lock.write"), 1_800_000_000)
    expect(out).toEqual({ stdout: "", stderr: "", sleptFor: "10" })
  })
})
