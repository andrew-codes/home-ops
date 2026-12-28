import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const playbooks = path.join(__dirname, "..")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Run = {
  status: number | null
  output: string
  dir: string
  calls: string[]
}

// Stand-ins for the commands the plays run on the node. Like the real etcd
// image, a tool that is not in STANDIN_TOOLS fails with the OCI runtime's
// "executable file not found" error, which is how the missing etcdutl showed up.
const kubectl = `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
i = args.index("--")
tool, rest = args[i + 1], args[i + 2:]
with open(os.environ["STANDIN_LOG"], "a") as f:
    f.write("kubectl exec %s\\n" % " ".join([tool] + rest))
if tool not in os.environ["STANDIN_TOOLS"].split(","):
    sys.stderr.write('OCI runtime exec failed: exec: "%s": executable file not found in $PATH: unknown\\n' % tool)
    sys.exit(1)
if tool == "etcdctl" and "status" in rest and os.environ.get("STANDIN_NO_ETCDCTL_STATUS"):
    sys.stderr.write('Error: unknown command "status" for "etcdctl snapshot"\\n')
    sys.exit(1)
if "save" in rest:
    open(rest[-1], "w").write(os.environ.get("STANDIN_SNAPSHOT", "SNAPSHOT"))
elif "status" in rest:
    if not open(rest[-1]).read().startswith("SNAPSHOT"):
        sys.stderr.write("Error: file is not a valid snapshot\\n")
        sys.exit(1)
    print("abcd1234, 12, 40, 20 kB")
`
const ctr = `#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
with open(os.environ["STANDIN_LOG"], "a") as f:
    f.write("ctr %s\\n" % " ".join(args))
if "pull" in args:
    sys.exit(0)
rest = args[args.index("run") + 1:]
mounts = {}
while rest[0].startswith("--"):
    flag = rest.pop(0)
    if flag == "--mount":
        parts = dict(p.split("=", 1) for p in rest.pop(0).split(","))
        mounts[parts["dst"]] = parts["src"]
image, _id, cmd = rest[0], rest[1], rest[2:]
if cmd[0] not in os.environ["STANDIN_TOOLS"].split(","):
    sys.stderr.write('ctr: exec: "%s": executable file not found in $PATH\\n' % cmd[0])
    sys.exit(1)
if cmd[1:] == ["version"]:
    sys.exit(0)
data_dir = cmd[cmd.index("--data-dir") + 1]
for dst, src in mounts.items():
    if data_dir.startswith(dst):
        data_dir = src + data_dir[len(dst):]
os.makedirs(os.path.join(data_dir, "member"))
open(os.path.join(data_dir, "member", "restored-by"), "w").write(cmd[0])
`
const kubeadm = `#!/usr/bin/env python3
print("registry.k8s.io/kube-apiserver:v1.32.13")
print("registry.k8s.io/etcd:3.5.24-0")
`

const runPlaybook = (
  playbook: string,
  tools: string[],
  setup: (dir: string) => void = () => undefined,
  vars: Record<string, string> = {},
  env: Record<string, string> = {},
): Run => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-state-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const [name, body] of Object.entries({ kubectl, ctr, kubeadm })) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 })
  }
  const node = path.join(dir, "node")
  fs.mkdirSync(path.join(node, "pki"), { recursive: true })
  fs.writeFileSync(path.join(node, "pki", "ca.key"), "private key")
  fs.mkdirSync(path.join(node, "etcd"))
  setup(dir)
  const extra: Record<string, string> = {
    hostname: "k8s-main",
    ansible_connection: "local",
    ansible_become: "false",
    snapshotPath: path.join(node, "etcd", "backup-snapshot.db"),
    pkiDir: path.join(node, "pki"),
    pkiArchive: path.join(node, "pki.tar.gz"),
    backupDir: path.join(dir, "backup"),
    restoreDir: path.join(dir, "backup"),
    kubeDir: path.join(node, "kubernetes"),
    etcdDataDir: path.join(node, "etcd-data"),
    etcdRestoreDir: path.join(node, "etcd-restore"),
    ...vars,
  }
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      path.join(playbooks, playbook),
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
        STANDIN_TOOLS: tools.join(","),
        STANDIN_LOG: path.join(dir, "calls.log"),
        ...env,
      },
    },
  )
  const log = path.join(dir, "calls.log")
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    dir,
    calls: fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").trim().split("\n")
      : [],
  }
}

const exists = (...parts: string[]) => fs.existsSync(path.join(...parts))

needsAnsible(describe)("backup-state.yml", () => {
  const nothingLeftOnNode = (run: Run) => {
    expect(exists(run.dir, "node", "etcd", "backup-snapshot.db")).toBe(false)
    expect(exists(run.dir, "node", "pki.tar.gz")).toBe(false)
  }

  it("checks the snapshot with etcdutl when the image has it", () => {
    const run = runPlaybook("backup-state.yml", ["etcdctl", "etcdutl"])
    expect(run.output).toContain("failed=0")
    expect(run.calls.some((c) => c.includes("etcdutl snapshot status"))).toBe(
      true,
    )
    expect(run.calls.some((c) => c.includes("etcdctl snapshot status"))).toBe(
      false,
    )
    expect(exists(run.dir, "backup", "etcd-snapshot.db")).toBe(true)
    expect(exists(run.dir, "backup", "pki.tar.gz")).toBe(true)
    nothingLeftOnNode(run)
  })

  it("falls back to etcdctl when the image has no etcdutl", () => {
    const run = runPlaybook("backup-state.yml", ["etcdctl"])
    expect(run.output).toContain("failed=0")
    expect(run.status).toBe(0)
    expect(run.calls.some((c) => c.includes("etcdctl snapshot status"))).toBe(
      true,
    )
    expect(exists(run.dir, "backup", "etcd-snapshot.db")).toBe(true)
    nothingLeftOnNode(run)
  })

  it("fails and removes the node copies when no tool can read the snapshot", () => {
    // A snapshot both tools reject.
    const run = runPlaybook(
      "backup-state.yml",
      ["etcdctl", "etcdutl"],
      () => undefined,
      {},
      { STANDIN_SNAPSHOT: "garbage" },
    )
    expect(run.status).not.toBe(0)
    expect(run.output).toContain("no tool in the etcd image could read")
    expect(exists(run.dir, "backup", "etcd-snapshot.db")).toBe(false)
    nothingLeftOnNode(run)
  })

  it("fails when the image has no tool that can read a snapshot", () => {
    // An etcd 3.6 style image: etcdctl has no snapshot status and etcdutl is
    // not installed.
    const run = runPlaybook(
      "backup-state.yml",
      ["etcdctl"],
      () => undefined,
      {},
      { STANDIN_NO_ETCDCTL_STATUS: "1" },
    )
    expect(run.status).not.toBe(0)
    expect(run.output).toContain("executable file not found")
    expect(exists(run.dir, "backup", "etcd-snapshot.db")).toBe(false)
    nothingLeftOnNode(run)
  })

  it("removes the PKI archive when a later step fails", () => {
    const run = runPlaybook(
      "backup-state.yml",
      ["etcdctl", "etcdutl"],
      () => undefined,
      {
        backupDir: "/proc/not-writable",
      },
    )
    expect(run.status).not.toBe(0)
    nothingLeftOnNode(run)
  })
})

// ansible's unarchive refuses the BSD tar macOS ships, so the restore play can
// only run where tar is GNU tar (Linux, CI, or macOS with gnu-tar on PATH).
const hasGnuTar = spawnSync("tar", ["--version"], {
  encoding: "utf8",
}).stdout.includes("GNU tar")

const restoreSuite = hasGnuTar ? needsAnsible(describe) : describe.skip
restoreSuite("restore-state.yml", () => {
  const prepare = (dir: string) => {
    const backup = path.join(dir, "backup")
    fs.mkdirSync(backup, { recursive: true })
    fs.writeFileSync(path.join(backup, "etcd-snapshot.db"), "SNAPSHOT")
    const pki = path.join(dir, "pki-src")
    fs.mkdirSync(pki)
    fs.writeFileSync(path.join(pki, "ca.key"), "private key")
    spawnSync("tar", ["-czf", path.join(backup, "pki.tar.gz"), "-C", pki, "."])
  }

  it("restores with etcdutl when the etcd image has it", () => {
    const run = runPlaybook(
      "restore-state.yml",
      ["etcdctl", "etcdutl"],
      prepare,
    )
    expect(run.output).toContain("failed=0")
    expect(run.status).toBe(0)
    expect(
      fs.readFileSync(
        path.join(run.dir, "node", "etcd-data", "member", "restored-by"),
        "utf8",
      ),
    ).toBe("etcdutl")
    expect(exists(run.dir, "node", "etcd-restore")).toBe(false)
    expect(exists(run.dir, "node", "pki.tar.gz")).toBe(false)
  })

  it("restores with etcdctl when the etcd image has no etcdutl", () => {
    const run = runPlaybook("restore-state.yml", ["etcdctl"], prepare)
    expect(run.output).toContain("failed=0")
    expect(run.status).toBe(0)
    expect(
      fs.readFileSync(
        path.join(run.dir, "node", "etcd-data", "member", "restored-by"),
        "utf8",
      ),
    ).toBe("etcdctl")
  })

  it("fails before touching etcd data when the image has no restore tool", () => {
    const run = runPlaybook("restore-state.yml", ["other"], (dir) => {
      prepare(dir)
      fs.mkdirSync(path.join(dir, "node", "etcd-data"), { recursive: true })
      fs.writeFileSync(path.join(dir, "node", "etcd-data", "keep"), "x")
    })
    expect(run.status).not.toBe(0)
    expect(exists(run.dir, "node", "etcd-data", "keep")).toBe(true)
    expect(exists(run.dir, "node", "etcd-restore")).toBe(false)
    expect(exists(run.dir, "node", "pki.tar.gz")).toBe(false)
  })
})
