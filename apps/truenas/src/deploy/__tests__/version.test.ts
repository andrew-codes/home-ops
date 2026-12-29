import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const tasks = path.join(__dirname, "..", "tasks", "version.yml")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// Runs tasks/version.yml against a stand-in midclt that prints `version` the
// way the real one does for a scalar: raw, not as JSON.
const runPlay = (version: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-version-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1 $2" = "call system.version" ] || { echo "unexpected midclt call: $*" >&2; exit 1; }
echo '${version}'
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
  vars:
    truenas_deploy_min_version: "27.0"
  tasks:
    - ansible.builtin.import_tasks: ${tasks}
`,
  )
  const result = spawnSync("ansible-playbook", [playbook], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ANSIBLE_NOCOLOR: "1",
      ANSIBLE_HOME: path.join(dir, "ansible-home"),
      ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
    },
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

needsAnsible(describe)("version task", () => {
  it.each([
    "TrueNAS-27.0.0",
    "TrueNAS-27.0.1",
    "TrueNAS-27.1.0",
    "TrueNAS-28.0.0",
  ])("accepts %s", (version) => {
    expect(runPlay(version).status).toBe(0)
  })

  it.each(["TrueNAS-25.10.8", "TrueNAS-26.0.0", "nonsense"])(
    "refuses %s before anything is written",
    (version) => {
      const result = runPlay(version)

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("needs TrueNAS 27.0 or later")
    },
  )
})
