import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// Runs tasks/datasets.yml against a stand-in midclt whose pool.dataset.query
// answers from the given ids, honouring the "id in [...]" filter, and logs
// every call. Needs ansible-playbook.
const runPlay = (existing: string[]) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-datasets-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const script = path.join(dir, "query.py")
  fs.writeFileSync(
    script,
    `import json, sys
have = ${JSON.stringify(existing)}
wanted = json.loads(sys.argv[1])[0][2]
print(json.dumps([{"id": i} for i in have if i in wanted]))
`,
  )
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
echo "$*" >> '${log}'
case "$1" in
  pool.dataset.query) python3 '${script}' "$2" ;;
  pool.dataset.create) echo '{}' ;;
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
    - ${path.join(deploy, "vars", "cloudsync.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", "datasets.yml")}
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
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : []
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
  }
}

const created = (calls: string[]) =>
  calls
    .filter((c) => c.startsWith("pool.dataset.create"))
    .map((c) => JSON.parse(c.slice(c.indexOf("{"))))

needsAnsible(describe)("datasets tasks", () => {
  it("creates tank/replicas/fast-nfs inheriting encryption and never the old name", () => {
    const result = runPlay(["tank/replicas", "fast/nfs"])

    expect(result.status).toBe(0)
    const made = created(result.calls)
    expect(made).toContainEqual({
      name: "tank/replicas/fast-nfs",
      create_ancestors: true,
      inherit_encryption: true,
    })
    expect(made.map((m) => m.name)).not.toContain("tank/replicas/nfs")
    expect(result.output).not.toContain("LEFTOVER")
  })

  it("reports a leftover tank/replicas/nfs without touching it", () => {
    const result = runPlay(["tank/replicas/nfs", "tank/replicas/fast-nfs"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("LEFTOVER: tank/replicas/nfs")
    expect(result.calls.filter((c) => /update|delete|rename/.test(c))).toEqual(
      [],
    )
    expect(created(result.calls).map((m) => m.name)).not.toContain(
      "tank/replicas/nfs",
    )
  })
})
