// Intent: the deploy stores the automatic sign-in password where an ordinary local user cannot
// read it, the way windows-dev does, and removes the readable copy.
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { parse, stringify } from "yaml"

type Task = Record<string, unknown> & {
  block?: Task[]
  rescue?: Task[]
  always?: Task[]
}

const PASSWORD = "correct horse 'battery' $staple"

const flatten = (tasks: Task[]): Task[] =>
  tasks.flatMap((task) =>
    task.block
      ? flatten([...task.block, ...(task.rescue ?? []), ...(task.always ?? [])])
      : [task],
  )

// The deploy's own tasks that hand the password to a module. Elevation needs Windows and
// names the password itself, so it alone is taken off; every argument, loop and other task
// variable stays as deploy.yml has it.
const passwordTasks = (): Task[] => {
  const [play] = parse(
    fs.readFileSync(path.join(__dirname, "..", "deploy.yml"), "utf8"),
  ) as { tasks: Task[] }[]
  return flatten(play.tasks)
    .map(({ become, become_method, vars, ...task }) => {
      const { ansible_become_user, ansible_become_password, ...others } =
        (vars ?? {}) as Record<string, unknown>
      return { ...task, vars: others }
    })
    .filter((task) => /windows_password/.test(JSON.stringify(task)))
}

// A stand-in for a Windows module, which records what the play sent to it.
const standIn = (name: string) => `#!/usr/bin/python
import json, os
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(
    path=dict(), name=dict(), data=dict(type="raw"), type=dict(), state=dict(default="present"),
    username=dict(), password=dict(no_log=False)))
with open(os.environ["CALLS"], "a") as f:
    f.write(json.dumps(dict(module="${name}", args={k: v for k, v in module.params.items() if v is not None})) + "\\n")
module.exit_json(changed=True)
`

needsAnsible(describe)("deploy.yml automatic sign-in", () => {
  let directory: string
  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "gaming-pc-sign-in-"))
  })
  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it("hands the password only to win_auto_logon", () => {
    const modules = path.join(
      directory,
      "ansible_collections/ansible/windows/plugins/modules",
    )
    fs.mkdirSync(modules, { recursive: true })
    for (const name of ["win_auto_logon", "win_regedit"]) {
      fs.writeFileSync(path.join(modules, `${name}.py`), standIn(name))
    }
    const playbook = path.join(directory, "sign-in.yml")
    fs.writeFileSync(
      playbook,
      stringify([
        { hosts: "all", gather_facts: false, tasks: passwordTasks() },
      ]),
    )
    const calls = path.join(directory, "calls")

    const run = spawnSync(
      "ansible-playbook",
      [
        "-i",
        "localhost,",
        "-c",
        "local",
        "-e",
        "ansible_python_interpreter={{ ansible_playbook_python }}",
        "-e",
        JSON.stringify({
          ansible_user: "gamer",
          ansible_hostname: "GAMING-PC",
          windows_password: PASSWORD,
        }),
        playbook,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ANSIBLE_COLLECTIONS_PATH: directory,
          CALLS: calls,
        },
      },
    )

    expect(run.status).toBe(0)
    const sent = fs
      .readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    // win_auto_logon keeps the password as an LSA secret and deletes the DefaultPassword
    // registry value; any other module given the password would store another copy.
    expect(
      sent.filter((call) =>
        JSON.stringify(call.args).includes("correct horse"),
      ),
    ).toEqual([
      {
        module: "win_auto_logon",
        args: expect.objectContaining({
          state: "present",
          username: "gamer",
          password: PASSWORD,
        }),
      },
    ])
  })
})
