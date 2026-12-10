import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.join(__dirname, "..", "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Options = {
  // a container the host already has
  existing?: "STOPPED" | "RUNNING"
  // the NIC the existing container has, when it has one
  existingNic?: string
  nic?: string
  // the refquota the dataset has, in bytes
  quota?: string
  checkMode?: boolean
  // a port something is already listening on, standing in for the old Pi-hole
  busyPort?: number
  // overrides for the play's own vars, as the caller or -e would
  vars?: Record<string, string>
}

type Result = {
  status: number | null
  output: string
  calls: string[]
  rootfs: string
}

const freePort = (): number => {
  const out = spawnSync("python3", [
    "-I",
    "-c",
    "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])",
  ])
  return Number(String(out.stdout).trim())
}

// What container.image.query_registry returns on TrueNAS 27.0: the name is
// "release:arch:variant" and the versions are build timestamps.
const registry = JSON.stringify(
  [
    ["bookworm", ["20261208_05:24", "20261209_05:24", "20261210_06:06"]],
    ["forky", ["20261208_05:24", "20261209_05:24", "20261210_05:24"]],
    ["trixie", ["20261208_05:24", "20261209_05:24", "20261210_05:24"]],
  ].map(([release, versions]) => ({
    name: `debian:${release}:amd64:default`,
    versions: (versions as string[]).map((version) => ({ version })),
  })),
)

const entry = (state: string) =>
  JSON.stringify([
    {
      id: 1,
      name: "pihole2",
      description: "Managed by home-ops apps/pihole. Do not edit by hand.",
      devices: [],
      memory: 4096,
      autostart: true,
      dataset: "fast/.truenas_containers/containers/pihole2",
      init: "/sbin/init",
      idmap: { type: "DEFAULT" },
      status: { state, pid: null, domain_state: null },
    },
  ])

// Runs the whole play (index.yml's tasks) against a stand-in midclt that keeps
// its state in files, so create then query behaves like the host. Needs
// ansible-playbook.
const runPlay = (options: Options = {}): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-container-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const mount = path.join(dir, "mnt")
  // the real NAS has the guest root directly at the dataset mount point
  const rootfs = mount
  fs.mkdirSync(path.join(rootfs, "etc"), { recursive: true })
  fs.mkdirSync(path.join(rootfs, "root"), { recursive: true })
  fs.writeFileSync(path.join(rootfs, "etc", "os-release"), "ID=debian\n")
  fs.mkdirSync(
    path.join(rootfs, "etc", "systemd", "system", "multi-user.target.wants"),
    {
      recursive: true,
    },
  )
  fs.mkdirSync(path.join(rootfs, "etc", "systemd", "network"), {
    recursive: true,
  })
  // a port nothing listens on until the stand-in container.start opens it
  const port = options.busyPort ?? freePort()
  const created = path.join(dir, "created")
  const started = path.join(dir, "started")
  const nicMade = path.join(dir, "nic")
  if (options.existing) fs.writeFileSync(created, "")
  if (options.existingNic) fs.writeFileSync(nicMade, "")
  // Detaches and listens for a while, like the guest's sshd once it boots.
  fs.writeFileSync(
    path.join(bin, "listener.py"),
    `import os, socket, sys, time
if os.fork():
    raise SystemExit
os.setsid()
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(5)
time.sleep(30)
`,
  )
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
job=""
[ "$1" = --job ] && { job=1; shift; }
echo "$job $*" >> '${log}'
case "$1" in
  system.version) echo TrueNAS-27.0.0 ;;
  container.device.nic_attach_choices) echo '{"BRIDGE": ["truenasbr0"], "MACVLAN": ["enp3s0f0np0", "enp3s0f1np1", "enx6a7793c18774"]}' ;;
  container.pool_choices) echo '{"fast": "fast", "tank": "tank"}' ;;
  container.image.query_registry) echo '${registry}' ;;
  container.query)
    if [ -e '${created}' ]; then
      if [ -e '${started}' ]; then echo '${entry("RUNNING")}'; else echo '${entry(options.existing ?? "STOPPED")}'; fi
    else echo '[]'; fi ;;
  container.create) [ -n "$job" ] || { echo "container.create is a job" >&2; exit 1; }; touch '${created}'; echo '{}' ;;
  pool.dataset.query) echo '[]' ;;
  pool.dataset.update) echo "pool.dataset.update hides internal datasets" >&2; exit 1 ;;
  container.device.query)
    if [ -e '${nicMade}' ]; then echo '[{"id": 3, "container": 1, "attributes": {"dtype": "NIC", "nic_attach": "${options.existingNic ?? ""}"}}]'; else echo '[]'; fi ;;
  container.device.create) touch '${nicMade}'; echo '{}' ;;
  container.start) touch '${started}'; python3 -I '${path.join(bin, "listener.py")}' ${port}; echo null ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  // zfs on the real NAS reads the hidden internal dataset that
  // pool.dataset.query hides. Keeps the quota in a file, like the host.
  const quota = path.join(dir, "refquota")
  fs.writeFileSync(quota, options.quota ?? "0")
  fs.writeFileSync(
    path.join(bin, "zfs"),
    `#!/bin/sh
echo "zfs $*" >> '${log}'
case "$1" in
  get)
    [ "$7" = fast/.truenas_containers/containers/pihole2 ] || { echo "dataset does not exist" >&2; exit 1; }
    printf 'refquota\\t%s\\nmountpoint\\t%s\\n' "$(cat '${quota}')" '${mount}' ;;
  set) echo "\${2#refquota=}" > '${quota}' ;;
  *) echo "unexpected zfs call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  // Reuse the real play by running it against localhost.
  const play = fs
    .readFileSync(path.join(root, "containers", "index.yml"), "utf8")
    .replace("connection: ssh", "connection: local")
    .replace("hosts: all", "hosts: localhost")
    .replace(/(\s)\.\.\/deploy\//g, `$1${path.join(root, "deploy")}/`)
    .replace(/(\s)tasks\//g, `$1${path.join(root, "containers", "tasks")}/`)
  const realPlaybook = path.join(dir, "real.yml")
  fs.writeFileSync(realPlaybook, play)
  const vars = {
    container_name: "pihole2",
    container_ip: "127.0.0.1",
    container_gateway: "10.0.0.1",
    container_ssh_keys: ["ssh-ed25519 AAAA test"],
    container_nic_attach: options.nic ?? "truenasbr0",
    ...options.vars,
    container_ssh_port: port,
    container_ssh_wait_timeout: 15,
    ansible_become: false,
  }
  const args = [realPlaybook, "--extra-vars", JSON.stringify(vars)]
  if (options.checkMode) args.push("--check")
  const result = spawnSync("ansible-playbook", args, {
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
    rootfs,
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) =>
    /container\.create|container\.start|container\.device\.create|pool\.dataset\.update|zfs set/.test(
      call,
    ),
  )

// Something listening on a port, in its own process because spawnSync blocks
// this one. Stands in for the old Pi-hole 2 answering on its address.
const listen = async (): Promise<{ port: number; stop: () => void }> => {
  const child = spawn("python3", [
    "-I",
    "-c",
    "import socket,sys,time\ns=socket.socket();s.bind(('127.0.0.1',0));s.listen(5)\nprint(s.getsockname()[1],flush=True)\ntime.sleep(60)",
  ])
  const port = await new Promise<number>((resolve) =>
    child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
  )
  return { port, stop: () => child.kill() }
}

describe("container play", () => {
  it("creates the container, caps its disk, attaches the NIC, seeds and starts it", () => {
    const result = runPlay()

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    const w = writes(result.calls)
    expect(w[0]).toMatch(/^1 container\.create \{/)
    expect(w[0]).toContain('"pool": "fast"')
    expect(w[0]).toContain(
      '"image": {"name": "debian:trixie:amd64:default", "version": "20261210_05:24"}',
    )
    expect(w[0]).toContain('"memory": 4096')
    expect(w[0]).toContain('"autostart": true')
    expect(w).toContain(
      "zfs set refquota=10737418240 fast/.truenas_containers/containers/pihole2",
    )
    expect(
      w.some(
        (c) =>
          c.includes("container.device.create") &&
          c.includes('"nic_attach": "truenasbr0"'),
      ),
    ).toBe(true)
    expect(w.some((c) => c.includes("container.start 1"))).toBe(true)
    const network = fs.readFileSync(
      path.join(
        result.rootfs,
        "etc/systemd/network/00-home-ops-static.network",
      ),
      "utf8",
    )
    expect(network).toContain("Address=127.0.0.1/8")
    expect(network).toContain("Gateway=10.0.0.1")
    expect(
      fs.readFileSync(
        path.join(result.rootfs, "root/.ssh/authorized_keys"),
        "utf8",
      ),
    ).toBe("ssh-ed25519 AAAA test\n")
  })

  it("continues a stopped container that has no NIC yet, without creating it again", () => {
    const result = runPlay({ existing: "STOPPED" })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    const w = writes(result.calls)
    expect(w.some((c) => c.includes("container.create"))).toBe(false)
    expect(
      w.some(
        (c) =>
          c.includes("container.device.create") &&
          c.includes('"container": 1') &&
          c.includes('"nic_attach": "truenasbr0"'),
      ),
    ).toBe(true)
    expect(
      fs.readFileSync(
        path.join(
          result.rootfs,
          "etc/systemd/network/00-home-ops-static.network",
        ),
        "utf8",
      ),
    ).toContain("Address=127.0.0.1/8")
  })

  it("does not set the quota again when it is already right", () => {
    const result = runPlay({ existing: "STOPPED", quota: "10737418240" })

    expect(result.status).toBe(0)
    expect(writes(result.calls).some((c) => c.includes("zfs set"))).toBe(false)
  })

  it("writes nothing in check mode", () => {
    const result = runPlay({ checkMode: true })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(fs.existsSync(path.join(result.rootfs, "root/.ssh"))).toBe(false)
  })

  it("leaves a running container with the right NIC untouched", async () => {
    const holder = await listen()
    try {
      const result = runPlay({
        existing: "RUNNING",
        existingNic: "truenasbr0",
        busyPort: holder.port,
      })

      expect(result.status).toBe(0)
      expect(result.output).toContain("so its root filesystem and")
      expect(
        writes(result.calls).filter((c) => !c.includes("zfs set")),
      ).toEqual([])
      expect(fs.existsSync(path.join(result.rootfs, "root/.ssh"))).toBe(false)
    } finally {
      holder.stop()
    }
  })

  it("refuses to create while something answers on the container's address", async () => {
    const holder = await listen()
    try {
      const result = runPlay({ busyPort: holder.port })

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("still answers on port 22")
      expect(writes(result.calls)).toEqual([])
    } finally {
      holder.stop()
    }
  })

  it("fails instead of guessing when the network attachment is not set", () => {
    const result = runPlay({ nic: "" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("container_nic_attach must name")
    expect(result.output).toContain(
      "enp3s0f0np0, enp3s0f1np1, enx6a7793c18774, truenasbr0",
    )
    expect(writes(result.calls)).toEqual([])
  })

  it("fails when the attachment is not one the host offers", () => {
    const result = runPlay({ nic: "eth9" })

    expect(result.status).not.toBe(0)
    expect(writes(result.calls)).toEqual([])
  })

  it("does not change a NIC attached somewhere else", () => {
    const result = runPlay({ existing: "STOPPED", existingNic: "enp3s0f0np0" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      'attached to "enp3s0f0np0", not "truenasbr0"',
    )
  })

  it("attaches a MACVLAN interface the same way as a bridge", () => {
    const result = runPlay({ nic: "enp3s0f1np1" })

    expect(result.status).toBe(0)
    expect(
      writes(result.calls).some(
        (c) =>
          c.includes("container.device.create") &&
          c.includes('"dtype": "NIC"') &&
          c.includes('"nic_attach": "enp3s0f1np1"'),
      ),
    ).toBe(true)
  })

  it("honors an explicit image version", () => {
    const result = runPlay({
      vars: { container_image_version: "20261209_05:24" },
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)[0]).toContain(
      '"image": {"name": "debian:trixie:amd64:default", "version": "20261209_05:24"}',
    )
  })

  it("fails when an explicit image version is not in the registry", () => {
    const result = runPlay({ vars: { container_image_version: "trixie" } })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain('version "trixie"')
    expect(writes(result.calls)).toEqual([])
  })

  it("fails clearly, listing what the registry offers, for an unknown release", () => {
    const result = runPlay({
      vars: { container_image_name: "debian:sid:amd64:default" },
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain('no image "debian:sid:amd64:default"')
    expect(result.output).toContain(
      "debian:trixie:amd64:default (20261208_05:24, 20261209_05:24, 20261210_05:24)",
    )
    expect(writes(result.calls)).toEqual([])
  })
})
