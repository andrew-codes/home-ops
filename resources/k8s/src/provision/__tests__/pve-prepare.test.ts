import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const playbook = path.join(__dirname, "..", "pve-prepare.yml")
const snippetNodePlaybook = path.join(__dirname, "..", "snippet-node.yml")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// Stand-ins for the Proxmox tools. Like a fresh pve-next, the storage's
// snippets directory does not exist even once the content type is enabled.
const pvesh = `#!/usr/bin/env python3
import json, os, sys
if "/cluster/resources" in sys.argv:
    print(os.environ["STANDIN_CLUSTER_VMS"])
    sys.exit(0)
print(json.dumps({"storage": "local", "type": "dir", "path": os.environ["STANDIN_STORAGE_PATH"], "content": os.environ["STANDIN_CONTENT"]}))
`
const pvesm = `#!/usr/bin/env python3
import os, sys
with open(os.environ["STANDIN_LOG"], "a") as f:
    f.write("pvesm %s\\n" % " ".join(sys.argv[1:]))
`
const qm = `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
state = os.environ["STANDIN_VM_STATE"]
with open(os.environ["STANDIN_LOG"], "a") as f:
    f.write("qm %s\\n" % " ".join(args))
if args[0] == "config":
    if args[1] != "9000":
        # The k8s-main guest itself: STANDIN_GUEST names a file when it exists.
        if not os.path.exists(os.environ["STANDIN_GUEST"]):
            sys.stderr.write("Configuration file does not exist\\n")
            sys.exit(2)
        print("name: k8s-main")
        sys.exit(0)
    if not os.path.exists(state):
        sys.stderr.write("Configuration file 'nodes/pve-next/qemu-server/9000.conf' does not exist\\n")
        sys.exit(2)
    print(open(state).read(), end="")
elif args[0] == "template":
    open(state, "a").write("template: 1\\n")
else:
    if args[0] == "create":
        open(state, "w").write("name: " + args[args.index("--name") + 1] + "\\n")
`

type Run = {
  status: number | null
  output: string
  storage: string
  calls: string[]
}

const KEYS = [
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox",
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's laptop: second",
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= {{ 7 * 7 }} café 😀",
]

// The cluster's VMs as `pvesh get /cluster/resources` lists them. Every node sees all of them.
const run = (
  setup: (dir: string, vmState: string) => void = () => undefined,
  vars: Record<string, unknown> = {},
  guestExists = false,
  file = playbook,
  clusterVms = "[]",
): Run => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-pve-prepare-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const [name, body] of Object.entries({ pvesh, pvesm, qm })) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 })
  }
  const storage = path.join(dir, "vz")
  fs.mkdirSync(storage)
  const image = path.join(dir, "image.img")
  fs.writeFileSync(image, "image")
  const vmState = path.join(dir, "vm-9000")
  const log = path.join(dir, "calls.log")
  fs.writeFileSync(log, "")
  setup(dir, vmState)
  const extra: Record<string, unknown> = {
    ansible_connection: "local",
    ansible_become: "false",
    snippet_owner: os.userInfo().username,
    snippet_group: String(process.getgid?.() ?? 0),
    hostname: "k8s-main",
    template_id: "9000",
    vm_id: "120144",
    vm_in_state: false,
    // Keys reach Ansible as text it never templates, as runPlaybook's secret variables
    // do: the third comment must not be evaluated.
    ssh_public_keys: KEYS.map((key) => ({ __ansible_unsafe: key })),
    template_image_url: `file://${image}`,
    template_image_path: path.join(dir, "downloaded.img"),
    ...vars,
  }
  const result = spawnSync(
    "ansible-playbook",
    ["-i", "localhost,", file, "-e", JSON.stringify(extra)],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_LOCALHOST_WARNING: "False",
        STANDIN_STORAGE_PATH: storage,
        STANDIN_CONTENT: "iso,vztmpl,backup",
        STANDIN_LOG: log,
        STANDIN_VM_STATE: vmState,
        STANDIN_GUEST: guestExists ? log : path.join(dir, "no-guest"),
        STANDIN_CLUSTER_VMS: clusterVms,
      },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    storage,
    calls: fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
  }
}

// Reads the snippet's keys with PyYAML, the parser cloud-init uses. Ansible brings its own
// PyYAML, so this works wherever the play does; the first python3 on PATH can lack it. The
// yaml npm package accepts snippets cloud-init cannot use: it joins an escaped surrogate
// pair into one character.
const readKeys = (snippet: string): unknown => {
  const keys = `${snippet}.keys.json`
  const result = spawnSync(
    "ansible",
    [
      "localhost",
      "--connection",
      "local",
      "--module-name",
      "copy",
      "--args",
      JSON.stringify({
        // ensure_ascii=False: the default escapes would let JSON.parse join the pair too.
        content:
          "{{ (lookup('file', snippet) | from_yaml).ssh_authorized_keys | to_json(ensure_ascii=False) }}",
        dest: keys,
      }),
      "--extra-vars",
      JSON.stringify({ snippet }),
    ],
    { encoding: "utf8" },
  )
  if (result.status !== 0) {
    throw new Error(`Cannot read the keys: ${result.stdout}${result.stderr}`)
  }
  return JSON.parse(fs.readFileSync(keys, "utf8"))
}

needsAnsible(describe)("pve-prepare.yml", () => {
  it("creates the missing snippets directory under the storage path and writes the user-data", () => {
    const result = run()

    expect(result.output).toContain("failed=0")
    expect(
      fs.statSync(path.join(result.storage, "snippets")).mode & 0o777,
    ).toBe(0o755)
    const snippet = path.join(result.storage, "snippets", "k8s-main-user.yaml")
    expect(fs.readFileSync(snippet, "utf8")).toContain("hostname: k8s-main")
    // Every key must arrive as the exact line given, whatever its comment holds (a
    // quote, a colon-space, a template marker, a character outside the basic plane).
    expect(readKeys(snippet)).toEqual(KEYS)
    expect(result.calls).toContain(
      "pvesm set local --content iso,vztmpl,backup,snippets",
    )
  })

  // HOO-217: Terraform gives no error for an empty or wrong place for the state, so the play
  // stops before it rewrites the running VM's cloud-init snippet.
  it("stops before any write when the guest exists and the state does not hold it", () => {
    const result = run(undefined, {}, true)

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("does not hold it")
    expect(
      result.calls.filter((call) => !call.startsWith("qm config")),
    ).toEqual([])
    expect(fs.existsSync(path.join(result.storage, "snippets"))).toBe(false)
  })

  it("goes on when the guest exists and the state holds it", () => {
    const result = run(undefined, { vm_in_state: true }, true)

    expect(result.status).toBe(0)
  })

  it("builds the template, importing the image into the boot disk", () => {
    const result = run()

    expect(result.calls.filter((call) => call.startsWith("qm "))).toEqual([
      "qm config 120144",
      "qm config 9000",
      expect.stringMatching(
        /^qm create 9000 --name ubuntu-2404-cloud .*--agent enabled=1 --serial0 socket$/,
      ),
      expect.stringMatching(
        /^qm set 9000 --scsi0 local-lvm:0,import-from=.*downloaded\.img,discard=on --ide2 local-lvm:cloudinit --boot order=scsi0$/,
      ),
      "qm template 9000",
    ])
  })

  // HOO-990: pve-node-2's template must sit under an ID no other node holds, or `qm create` fails
  // after the play has rewritten the snippet.
  it("refuses to build a template under an ID another node holds, before any create", () => {
    const result = run(
      undefined,
      {},
      false,
      playbook,
      JSON.stringify([{ vmid: 9000, node: "pve-next", type: "qemu" }]),
    )

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("held by another node of the cluster")
    expect(result.calls.filter((call) => call.startsWith("qm create"))).toEqual(
      [],
    )
  })

  it("is a no-op for an existing template and an existing snippets directory", () => {
    const result = run((dir, vmState) => {
      fs.writeFileSync(vmState, "name: ubuntu-2404-cloud\ntemplate: 1\n")
      fs.mkdirSync(path.join(dir, "vz", "snippets"))
    })

    expect(result.output).toContain("failed=0")
    expect(result.calls.filter((call) => call.startsWith("qm "))).toEqual([
      "qm config 120144",
      "qm config 9000",
    ])
  })
})

// HOO-544: the node that takes k8s-main needs the same snippet the move checks for. The node
// play writes it, and nothing else: no template, no VM and no state check.
// The play's own login, read from the file: the run overrides the connection, so no other test sees it. A node
// of its own has only root (as storage-bridge.yml, storage-verify.yml and storage-probe.yml connect).
const playLogin = (file: string): unknown => {
  const [play] = parse(fs.readFileSync(file, "utf8")) as Array<
    Record<string, unknown>
  >
  return { remote_user: play?.remote_user, become: play?.become }
}

describe("snippet-node.yml login", () => {
  it("connects to pve-node-2 as root, without sudo", () => {
    expect(playLogin(snippetNodePlaybook)).toEqual({
      remote_user: "root",
      become: false,
    })
  })
})

needsAnsible(describe)("snippet-node.yml", () => {
  it("writes the k8s-main snippet on the node and enables snippets there, touching no VM", () => {
    const result = run(undefined, {}, false, snippetNodePlaybook)

    expect(result.output).toContain("failed=0")
    const snippet = path.join(result.storage, "snippets", "k8s-main-user.yaml")
    expect(fs.readFileSync(snippet, "utf8")).toContain("hostname: k8s-main")
    expect(readKeys(snippet)).toEqual(KEYS)
    expect(result.calls).toContain(
      "pvesm set local --content iso,vztmpl,backup,snippets",
    )
    expect(result.calls.filter((call) => call.startsWith("qm "))).toEqual([])
  })
})
