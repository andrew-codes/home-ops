import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

// A deploy on a node with volumes attached and an address from DHCP hung in
// shutdown until it was power cycled. The rule that prevents it, checked here for
// every state of up to two disks: the deploy logs out only when no iSCSI disk is
// in use, and "Remove kubelet data" and the reboot run only when no session is
// left. `kubeadm reset` empties kubelet's directory before that, after it has
// unmounted the volumes there.

const deployment = path.join(__dirname, "..", "..")
const REBOOT = "Reboot all the kubernetes nodes"

type Task = { name: string; [module: string]: unknown }

const readYaml = <T>(file: string): T =>
  parse(fs.readFileSync(file, "utf8")) as T

// The tasks `nx run resource-k8s:deploy` runs, in order, up to the reboot.
const deployTasks = (): Task[] => {
  const tasks = readYaml<{ import_playbook: string }[]>(
    path.join(deployment, "deploy.yml"),
  ).flatMap(({ import_playbook }) => {
    const playbook = path.join(deployment, import_playbook)
    return readYaml<{ tasks: Task[] }[]>(playbook)
      .flatMap((play) => play.tasks)
      .flatMap((task) => {
        const file = task["ansible.builtin.import_tasks"]
        return typeof file === "string" && file.endsWith("iscsi-detach.yml")
          ? readYaml<Task[]>(path.join(path.dirname(playbook), file)).map(
              (t) => ({ ...t, detach: true }),
            )
          : [task]
      })
  })
  return tasks.slice(0, tasks.findIndex((t) => t.name === REBOOT) + 1)
}

// What an exclusive open of the disk answers: it opens, its server is gone, it
// is in use for two more checks, or it stays in use.
const diskStates = ["free", "offline", "busy twice", "busy"] as const
type Case = { disks: (typeof diskStates)[number][]; logoutFails: boolean }

const cases: Case[] = [
  [],
  ...diskStates.map((a) => [a]),
  ...diskStates.flatMap((a) => diskStates.map((b) => [a, b])),
].flatMap((disks) =>
  [false, true].map((logoutFails) => ({ disks, logoutFails })),
)

// Put in front of the script of the wait task, in place of the kernel.
const kernel = `import os
real_open = os.open
def exclusive_open(path, flags, *args):
    assert flags & os.O_EXCL, "not an exclusive open"
    file = os.path.join(os.environ["SESSIONS"], "..", "disks", os.path.basename(path))
    with open(file) as f:
        state = f.read()
    if state == "offline":
        raise OSError(6, "No such device or address")
    if state == "free":
        return real_open("/dev/null", os.O_RDONLY)
    if state != "busy":
        with open(file, "w") as f:
            f.write({"busy twice": "busy once", "busy once": "free"}[state])
    raise OSError(16, "Device or resource busy")
os.open = exclusive_open
`

// Like the real one, it takes the sessions away only in session mode, which
// needs no node record. It logs the disks that are in use at that moment.
const iscsiadm = `#!/bin/sh
cd "$SESSIONS/.." || exit 1
echo "iscsiadm $*" >> calls
if grep -qvE '^(free|offline)$' disks/*; then echo "logged out in use" >> calls; fi
[ "$*" = "-m session --logout" ] || exit 7
[ -e logout-fails ] && exit 8
rm -rf sysfs/session*
`

const suite = needsAnsible(describe)
suite("the deploy of a node with iSCSI volumes attached", () => {
  let dir: string
  const result = new Map<Case, { calls: string[]; sessions: number }>()
  let output = ""

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-iscsi-detach-"))
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin)
    const python = spawnSync(
      "python3",
      ["-c", "import sys; print(sys.executable)"],
      { encoding: "utf8" },
    ).stdout.trim()
    fs.writeFileSync(path.join(dir, "kernel.py"), kernel)
    fs.writeFileSync(
      path.join(bin, "python3"),
      `#!/bin/sh\nexec ${python} -c "$(cat ${dir}/kernel.py)\n$2"\n`,
      { mode: 0o755 },
    )
    fs.writeFileSync(path.join(bin, "iscsiadm"), iscsiadm, { mode: 0o755 })

    const node = (i: number) => path.join(dir, `node${i}`)
    cases.forEach(({ disks, logoutFails }, i) => {
      fs.mkdirSync(path.join(node(i), "disks"), { recursive: true })
      fs.mkdirSync(path.join(node(i), "sysfs"))
      disks.forEach((state, n) => {
        fs.writeFileSync(path.join(node(i), "disks", `sd${n}`), state)
        fs.mkdirSync(
          path.join(
            node(i),
            `sysfs/session${n}/device/target${n}:0:0/${n}:0:0:1/block/sd${n}`,
          ),
          { recursive: true },
        )
      })
      if (logoutFails) fs.writeFileSync(path.join(node(i), "logout-fails"), "")
    })

    // The detach tasks are the real ones, with a shorter wait. Every other task
    // only logs its name, and how many sessions are open, because it would change
    // this computer.
    const play = {
      hosts: "all",
      connection: "local",
      gather_facts: false,
      // Here and not for ansible-playbook, which may put its own python3 first.
      environment: { PATH: `${bin}:${process.env.PATH}` },
      vars: {
        ansible_python_interpreter: python,
        iscsi_session_sysfs: `${dir}/{{ inventory_hostname }}/sysfs`,
      },
      tasks: deployTasks().map(({ detach, ...task }) =>
        detach
          ? { ...task, ...(task.until ? { retries: 3, delay: 0 } : {}) }
          : {
              name: task.name,
              raw: `cd ${dir}/{{ inventory_hostname }}; echo '${task.name}' with $(ls sysfs | wc -l) >> calls`,
            },
      ),
    }
    fs.writeFileSync(path.join(dir, "play.yml"), JSON.stringify([play]))
    const run = spawnSync(
      "ansible-playbook",
      [
        "--forks=20",
        "-i",
        cases.map((_, i) => `node${i},`).join(""),
        path.join(dir, "play.yml"),
      ],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        },
      },
    )
    output = `${run.stdout}${run.stderr}`
    cases.forEach((c, i) =>
      result.set(c, {
        calls: fs
          .readFileSync(path.join(node(i), "calls"), "utf8")
          .trim()
          .split("\n"),
        sessions: fs.readdirSync(path.join(node(i), "sysfs")).length,
      }),
    )
  }, 300_000)

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(
    cases.map(
      (c) =>
        [
          `${c.disks.join(" and ") || "no disk"}${c.logoutFails ? ", logout fails" : ""}`,
          c,
        ] as const,
    ),
  )("keeps the rule with %s", (_name, c) => {
    const { calls, sessions } = result.get(c)!
    const afterReset = calls.slice(
      calls.findIndex((call) => call.startsWith("Reset cluster")) + 1,
    )
    const logout = "iscsiadm -m session --logout"

    if (c.disks.includes("busy")) {
      expect(afterReset).toEqual([])
      expect(sessions).toBe(c.disks.length)
    } else if (c.disks.length > 0 && c.logoutFails) {
      expect(afterReset).toEqual([logout])
    } else {
      expect(afterReset.filter((call) => call.startsWith("iscsiadm"))).toEqual(
        c.disks.length > 0 ? [logout] : [],
      )
      const after = afterReset.slice(c.disks.length > 0 ? 1 : 0)
      expect(after).toContain("Remove kubelet data with 0")
      expect(after[after.length - 1]).toBe(`${REBOOT} with 0`)
      expect(after.filter((call) => !call.endsWith(" with 0"))).toEqual([])
    }
  })

  it("names the disk that is in use", () => {
    const i = cases.findIndex(
      (c) => c.disks[0] === "free" && c.disks[1] === "busy",
    )
    expect(output).toMatch(
      new RegExp(
        `fatal: \\[node${i}\\].*Still in use, so not detached: /dev/sd1"`,
      ),
    )
  })
})
