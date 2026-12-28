import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const playbooks = path.join(__dirname, "..")
const deployment = path.join(playbooks, "..")
const tmpDirs: string[] = []
const key = "fs.inotify.max_user_instances"

type Task = { name: string; [module: string]: unknown }

const readYaml = <T>(file: string): T =>
  parse(fs.readFileSync(file, "utf8")) as T

const limit = readYaml<{ inotify_max_user_instances: number }>(
  path.join(deployment, "vars", "kernel-limits.yml"),
).inotify_max_user_instances

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-kernel-limits-"))
  tmpDirs.push(dir)
  return dir
}

const playbook = (
  dir: string,
  args: string[],
  env: Record<string, string> = {},
) => {
  const result = spawnSync("ansible-playbook", ["-i", "localhost,", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ANSIBLE_NOCOLOR: "1",
      ANSIBLE_LOCALHOST_WARNING: "false",
      ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
      ...env,
    },
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

it("allows 8192 instances", () => {
  // The value the node's owner accepted: one per container plus one per pod
  // had filled the default of 128.
  expect(limit).toBe(8192)
})

// The real task changes the kernel it runs on. A stand-in takes the place of
// sysctl, and as root a missed stand-in would change this host, so root skips.
const itUnprivileged = process.getuid?.() === 0 ? it.skip : needsAnsible(it)

describe("tasks/kernel-limits.yml", () => {
  const apply = (dir: string) => {
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin, { recursive: true })
    const log = path.join(dir, "sysctl.log")
    const live = path.join(dir, "live")
    // Answers a read with the stand-in live value and records a write to it.
    fs.writeFileSync(
      path.join(bin, "sysctl"),
      `#!/bin/sh
echo "$@" >> "${log}"
# Flags only: a scratch path can hold "-w" or "-n" itself.
case "$1 $2" in
  "-w "*) echo "\${2#*=}" > "${live}" ;;
  "-e -n") cat "${live}" ;;
  "-p "*) sed -n 's/.*=//p' "$2" > "${live}" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    )
    const play = [
      {
        hosts: "localhost",
        connection: "local",
        become: false,
        gather_facts: false,
        vars_files: [path.join(deployment, "vars", "kernel-limits.yml")],
        tasks: readYaml<Task[]>(
          path.join(deployment, "tasks", "kernel-limits.yml"),
        ),
      },
    ]
    const file = path.join(dir, "play.yml")
    fs.writeFileSync(file, JSON.stringify(play))
    // Extra vars, because the vars file would win over a play variable and
    // point the task at this host's /etc.
    const run = playbook(
      dir,
      [
        file,
        "--extra-vars",
        JSON.stringify({
          inotify_sysctl_file: path.join(dir, "90-inotify.conf"),
        }),
      ],
      { PATH: `${bin}:${process.env.PATH}` },
    )
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""
    fs.rmSync(log, { force: true })
    return { ...run, calls }
  }

  itUnprivileged(
    "writes the file and sets the live value, then changes nothing",
    () => {
      const dir = scratch()
      fs.writeFileSync(path.join(dir, "live"), "128\n")
      const conf = path.join(dir, "90-inotify.conf")

      const first = apply(dir)
      expect(first.status).toBe(0)
      expect(first.output).toContain("changed=2")
      expect(fs.readFileSync(conf, "utf8")).toBe(`${key}=${limit}\n`)
      expect(fs.readFileSync(path.join(dir, "live"), "utf8")).toBe(`${limit}\n`)

      const second = apply(dir)
      expect(second.status).toBe(0)
      expect(second.output).toContain("changed=0")
      expect(second.calls).not.toMatch(/^-w /m)
    },
  )

  // The file alone does not prove the running kernel has the value.
  itUnprivileged("sets the live value when the file already holds it", () => {
    const dir = scratch()
    fs.writeFileSync(path.join(dir, "live"), "128\n")
    fs.writeFileSync(path.join(dir, "90-inotify.conf"), `${key}=${limit}\n`)

    expect(apply(dir).status).toBe(0)
    expect(fs.readFileSync(path.join(dir, "live"), "utf8")).toBe(`${limit}\n`)
  })

  // Other spellings of this key that sysctl takes. A leading "-" is its own
  // syntax, and the reload would apply that line last.
  itUnprivileged.each([`-${key}=128`, "fs/inotify/max_user_instances=128"])(
    "rewrites a file that also holds %s",
    (line) => {
      const dir = scratch()
      const conf = path.join(dir, "90-inotify.conf")
      fs.writeFileSync(path.join(dir, "live"), "128\n")
      fs.writeFileSync(conf, `${key}=${limit}\n${line}\n`)

      expect(apply(dir).status).toBe(0)
      expect(fs.readFileSync(conf, "utf8")).toBe(`${key}=${limit}\n`)
      expect(fs.readFileSync(path.join(dir, "live"), "utf8")).toBe(`${limit}\n`)
    },
  )

  itUnprivileged("refuses a drop-in that holds another setting", () => {
    const dir = scratch()
    const conf = path.join(dir, "90-inotify.conf")
    const mixed = `${key}=128\nfs.inotify.max_user_watches=524288\n`
    fs.writeFileSync(path.join(dir, "live"), "128\n")
    fs.writeFileSync(conf, mixed)

    const run = apply(dir)

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("fs.inotify.max_user_watches=524288")
    expect(fs.readFileSync(conf, "utf8")).toBe(mixed)
    expect(fs.readFileSync(path.join(dir, "live"), "utf8")).toBe("128\n")
    expect(run.calls).toBe("")
  })

  it("keeps the drop-in at /etc/sysctl.d/90-inotify.conf", () => {
    expect(
      readYaml<{ inotify_sysctl_file: string }>(
        path.join(deployment, "vars", "kernel-limits.yml"),
      ).inotify_sysctl_file,
    ).toBe("/etc/sysctl.d/90-inotify.conf")
  })

  it.each(["kernel-limits.yml", "prepare.yml"])("is imported by %s", (file) => {
    const plays = readYaml<{ tasks: Task[]; vars_files: string[] }[]>(
      path.join(playbooks, file),
    )
    expect(
      plays
        .flatMap((p) => p.tasks)
        .map((t) => t["ansible.builtin.import_tasks"]),
    ).toContain("../tasks/kernel-limits.yml")
    expect(plays.flatMap((p) => p.vars_files)).toContain(
      "{{ playbook_dir }}/../vars/kernel-limits.yml",
    )
  })
})

needsAnsible(describe)("verify-kernel-limits.yml", () => {
  type Options = {
    live?: string
    conf?: string | null
    processes?: { uid: number; euid?: number; fds: string[] }[]
  }

  const verify = (options: Options = {}) => {
    const dir = scratch()
    const live = path.join(dir, "live")
    fs.writeFileSync(live, `${options.live ?? limit}\n`)
    const conf = path.join(dir, "90-inotify.conf")
    if (options.conf !== null) {
      fs.writeFileSync(conf, options.conf ?? `${key}=${limit}\n`)
    }
    const proc = path.join(dir, "proc")
    fs.mkdirSync(proc)
    ;(options.processes ?? []).forEach(({ uid, euid = uid, fds }, i) => {
      const fdDir = path.join(proc, String(i + 1), "fd")
      fs.mkdirSync(fdDir, { recursive: true })
      fs.writeFileSync(
        path.join(proc, String(i + 1), "status"),
        `Name:\tcontainerd-shim\nUid:\t${uid}\t${euid}\t${euid}\t${euid}\n`,
      )
      fds.forEach((target, fd) =>
        fs.symlinkSync(target, path.join(fdDir, String(fd))),
      )
    })
    return playbook(dir, [
      path.join(playbooks, "verify-kernel-limits.yml"),
      "--extra-vars",
      JSON.stringify({
        ansible_connection: "local",
        ansible_become: false,
        inotify_live_file: live,
        inotify_sysctl_file: conf,
        proc_dir: proc,
      }),
    ])
  }

  it("passes and counts only the inotify instances of root", () => {
    const run = verify({
      processes: [
        {
          uid: 0,
          fds: ["/dev/null", "anon_inode:inotify", "anon_inode:inotify"],
        },
        { uid: 0, fds: ["anon_inode:inotify", "anon_inode:[eventpoll]"] },
        { uid: 1000, fds: ["anon_inode:inotify"] },
        // A setuid program is charged to root, and a root service that
        // dropped to a user is not.
        {
          uid: 1000,
          euid: 0,
          fds: ["anon_inode:inotify", "anon_inode:inotify"],
        },
        { uid: 0, euid: 1000, fds: ["anon_inode:inotify"] },
      ],
    })

    expect(run.status).toBe(0)
    expect(run.output).not.toContain("FAIL -")
    expect(run.output).toContain("root holds an estimated 5 inotify instances")
  })

  // The rule: verify succeeds only when both checks pass. The passing test
  // above is one of the four states, and these are the other three, followed by
  // other ways a file fails.
  const other = `${key}=128`
  it.each<[string, Options, number, string]>([
    ["only the live value is wrong", { live: "128" }, 1, "(found: 128)"],
    ["only the file is wrong", { conf: `${other}\n` }, 1, `(found: ${other})`],
    ["both are wrong", { live: "128", conf: `${other}\n` }, 2, "(found: 128)"],
    ["the file is missing", { conf: null }, 1, "(found: none)"],
    [
      "a later line in the file undoes the limit",
      { conf: `${key}=${limit}\n-${other}\n` },
      1,
      `-${other})`,
    ],
    [
      "the file holds another setting",
      { conf: `${key}=${limit}\nvm.swappiness=1\n` },
      1,
      "vm.swappiness=1)",
    ],
  ])("fails when %s", (_case, options, failed, found) => {
    const run = verify(options)

    expect(run.status).not.toBe(0)
    expect(run.output).toContain(`${failed} of 2 kernel limit checks failed`)
    expect(run.output).toContain(found)
  })

  it("accepts a comment beside the setting", () => {
    expect(verify({ conf: `# limit\n\n${key} = ${limit}\n` }).status).toBe(0)
  })
})
