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

type Result = { status: number | null; output: string; calls: string[] }

type Host = {
  protocols: string[]
  enable: boolean
  state: "RUNNING" | "STOPPED"
}

// Runs tasks/nfs.yml against a stand-in midclt that prints the given NFS state
// and logs every call. It rejects any midclt flag the real one does not have
// (-job is read by argparse as -j -o -b). Needs ansible-playbook.
const runPlay = (host: Host): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-nfs-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
[ "$1" = -j ] && { job=1; shift; }
case "$1" in -*) echo "midclt: unrecognized flag $1" >&2; exit 2 ;; esac
echo "$*" >> '${log}'
case "$1" in
  nfs.config) echo '{"id": 1, "servers": 8, "protocols": ${JSON.stringify(host.protocols)}}' ;;
  service.query) echo '[{"service": "nfs", "enable": ${host.enable}, "state": "${host.state}"}]' ;;
  nfs.update|service.update) echo '{}' ;;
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
    - ${path.join(deploy, "vars", "replication.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", "nfs.yml")}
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

const writes = (calls: string[]): string[] =>
  calls.filter((call) => !/^(nfs\.config|service\.query)/.test(call))

needsAnsible(describe)("nfs tasks", () => {
  it("turns on NFSv4, enable and start on a host where NFS is off", () => {
    const result = runPlay({
      protocols: ["NFSV3"],
      enable: false,
      state: "STOPPED",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([
      'nfs.update {"protocols": ["NFSV3", "NFSV4"]}',
      'service.update nfs {"enable": true}',
      "service.control START nfs {}",
    ])
    expect(result.output).toContain("added NFSV4")
  })

  it("changes nothing on a host that already serves NFSv4 and runs", () => {
    const result = runPlay({
      protocols: ["NFSV3", "NFSV4"],
      enable: true,
      state: "RUNNING",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
  })

  it("only starts a service that is enabled but stopped", () => {
    const result = runPlay({
      protocols: ["NFSV4"],
      enable: true,
      state: "STOPPED",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual(["service.control START nfs {}"])
  })
})
