import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const playbook = path.join(__dirname, "..", "pve-prepare.yml")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// One stand-in for pvesh, pvesm and qm: it answers each `pvesh get` from a file and
// records every other call, which is every write.
const standIn = `#!/usr/bin/env python3
import json, os, sys
tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]
if tool == "pvesh" and args[0] == "get":
    answers = json.load(open(os.environ["STANDIN_ANSWERS"]))
    if args[1] not in answers:
        sys.stderr.write("no such path " + args[1])
        sys.exit(2)
    print(json.dumps(answers[args[1]]))
    sys.exit(0)
with open(os.environ["STANDIN_LOG"], "a") as f:
    f.write("%s %s\\n" % (tool, " ".join(args)))
`

// The entries \`pvesh get /cluster/status\` lists.
const cluster = (quorate: number) => ({
  type: "cluster",
  id: "cluster",
  name: "home",
  nodes: 2,
  quorate,
  version: 2,
})
const node = (name: string, local: number, online = 1) => ({
  type: "node",
  id: `node/${name}`,
  name,
  local,
  online,
})
const joined = [cluster(1), node("pve-next", 0), node("node-b", 1)]

const guest = (
  vmid: number,
  name: string,
  onNode: string,
  maxmemGiB: number,
) => ({
  vmid,
  name,
  node: onNode,
  status: "running",
  maxmem: maxmemGiB * 1073741824,
  template: 0,
})

type Setup = {
  status?: unknown[]
  guests?: unknown[]
  vars?: Record<string, unknown>
}

const run = ({ status = joined, guests = [], vars = {} }: Setup = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-ci-pve-prepare-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const name of ["pvesh", "pvesm", "qm"]) {
    fs.writeFileSync(path.join(bin, name), standIn, { mode: 0o755 })
  }
  const storage = path.join(dir, "vz")
  fs.mkdirSync(storage)
  const image = path.join(dir, "image.img")
  fs.writeFileSync(image, "image")
  const answers = path.join(dir, "answers.json")
  fs.writeFileSync(
    answers,
    JSON.stringify({
      "/cluster/status": status,
      "/cluster/resources": guests,
      "/nodes/node-b/storage/tank-vm/status": {
        content: "images,rootdir",
        avail: 900 * 1073741824,
      },
      // A 128 GB node.
      "/nodes/node-b/status": { memory: { total: 132595118080 } },
      "/storage/local": {
        storage: "local",
        type: "dir",
        path: storage,
        content: "iso,vztmpl,backup",
      },
    }),
  )
  const log = path.join(dir, "calls.log")
  fs.writeFileSync(log, "")
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      playbook,
      "-e",
      JSON.stringify({
        ansible_connection: "local",
        ansible_become: "false",
        snippet_owner: os.userInfo().username,
        snippet_group: String(process.getgid?.() ?? 0),
        template_image_url: `file://${image}`,
        template_image_path: path.join(dir, "downloaded.img"),
        template_image_checksum: `sha256:${createHash("sha256").update("image").digest("hex")}`,
        pve_node: "node-b",
        cluster_node: "pve-next",
        vm_id: "30200",
        vm_name: "k8s-ci",
        vm_in_state: false,
        template_id: "30201",
        template_name: "ubuntu-2404-cloud-ci",
        disk_storage: "tank-vm",
        snippet_storage: "local",
        snippet_name: "k8s-ci-user.yaml",
        memory_mib: 24576,
        host_reserve_mib: 8192,
        disk_gib: 100,
        ssh_public_keys: [
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
        ],
        ...vars,
      }),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_LOCALHOST_WARNING: "False",
        STANDIN_ANSWERS: answers,
        STANDIN_LOG: log,
      },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    snippet: path.join(storage, "snippets", "k8s-ci-user.yaml"),
    writes: fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
  }
}

needsAnsible(describe)("pve-prepare.yml", () => {
  // Proxmox cannot join a node that already holds a guest, a template included.
  it.each([
    ["a standalone node", [node("node-b", 1)]],
    [
      "a node the cluster does not list",
      [cluster(1), node("pve-next", 1), node("node-c", 0)],
    ],
    [
      "a cluster without quorum",
      [cluster(0), node("pve-next", 0, 0), node("node-b", 1)],
    ],
  ])("writes nothing on %s", (_case, status) => {
    const result = run({ status })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Nothing was changed")
    expect(result.writes).toEqual([])
    expect(fs.existsSync(result.snippet)).toBe(false)
  })

  it("writes the snippet and builds the template on a joined node", () => {
    const result = run()

    expect(result.output).toContain("failed=0")
    expect(fs.readFileSync(result.snippet, "utf8")).toContain(
      "qemu-guest-agent",
    )
    expect(result.writes).toEqual([
      "pvesm set local --content iso,vztmpl,backup,snippets",
      expect.stringMatching(/^qm create 30201 --name ubuntu-2404-cloud-ci /),
      expect.stringMatching(
        /^qm set 30201 --scsi0 tank-vm:0,import-from=\S+downloaded\.img,discard=on --ide2 tank-vm:cloudinit /,
      ),
      "qm template 30201",
    ])
  })

  it("counts only this node's running guests against its memory", () => {
    const result = run({
      guests: [guest(100, "elsewhere", "pve-next", 100)],
    })

    expect(result.output).toContain("failed=0")
  })

  it("writes nothing when the VM does not fit beside the node's guests", () => {
    const result = run({ guests: [guest(101, "large", "node-b", 96)] })

    expect(result.output).toContain("Not enough memory")
    expect(result.writes).toEqual([])
  })

  it.each([
    [
      "belongs to another guest",
      guest(30200, "other", "node-b", 4),
      "is not the k8s-ci VM",
    ],
    [
      "is the CI VM and the Terraform state lacks it",
      guest(30200, "k8s-ci", "node-b", 24),
      "does not hold it",
    ],
  ])("writes nothing when the VM id %s", (_case, existing, message) => {
    const result = run({ guests: [existing] })

    expect(result.output).toContain(message)
    expect(result.writes).toEqual([])
  })
})
