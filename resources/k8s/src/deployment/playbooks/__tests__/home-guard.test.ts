// Source: the approved plan HOO-440 "Plan closing home network routes into the
// cluster": a packet arriving from the home or storage network for an address
// that is not the node's own is dropped before the Service lookup, one for the
// node's own address passes, Flannel's port 8472 is closed, and the guard takes
// its own rule out when the registry stops answering.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, parseAllDocuments } from "yaml"

const repo = path.join(__dirname, "..", "..", "..", "..", "..", "..")
const base = path.join(repo, "infrastructure", "base", "home-guard")
const lab = path.join(base, "tests", "lab.sh")
const guard = path.join(base, "guard.nft")
const dropEverything = path.join(base, "tests", "drop-everything.nft")

// The lab needs root in a network namespace: a user namespace where the kernel
// allows it, otherwise passwordless sudo, as on a hosted CI runner.
const rootless = ["unshare", "-Urn"]
const asRoot = ["sudo", "-n", "unshare", "-n"]
const wrapper = ((): string[] => {
  for (const w of [rootless, asRoot]) {
    if (spawnSync(w[0], [...w.slice(1), "true"]).status === 0) return w
  }
  throw new Error(
    "no way to get a throwaway network namespace: neither `unshare -Urn` nor `sudo -n unshare -n` works",
  )
})()

const out = fs.mkdtempSync(path.join(os.tmpdir(), "home-guard-"))
afterAll(() => fs.rmSync(out, { recursive: true, force: true }))

const run = (mode: string, rules: string): string => {
  const r = spawnSync(
    wrapper[0],
    [...wrapper.slice(1), "bash", lab, mode, rules],
    { encoding: "utf8", env: { ...process.env, OUT: out }, timeout: 60_000 },
  )
  if (r.status !== 0) throw new Error(`lab failed: ${r.stderr}\n${r.stdout}`)
  return r.stdout
}

// "<interface> <destination> <proto> <port>" -> packets that got past the guard.
const reach = (rules: string): Record<string, number> =>
  Object.fromEntries(
    run("reach", rules)
      .trim()
      .split("\n")
      .map((line) => {
        const parts = line.split(" ")
        return [parts.slice(0, 4).join(" "), Number(parts[4])]
      }),
  )

// Node addresses: eth0 10.1.0.2, enp6s19 192.168.20.2. Pod 10.244.0.5, Service
// 10.96.0.10, tailnet gateway 100.122.209.125, unused home address 10.1.0.77,
// NAS storage address 192.168.20.1.
const dropped = [
  "eth0 10.244.0.5 tcp 9999",
  "eth0 10.96.0.10 tcp 9999",
  "eth0 100.122.209.125 tcp 9999",
  "eth0 10.1.0.77 tcp 9999",
  "eth0 192.168.20.1 tcp 9999",
  "enp6s19 10.244.0.5 tcp 9999",
  "enp6s19 192.168.20.1 tcp 9999",
  "eth0 10.1.0.2 udp 8472",
]
const passed = [
  "eth0 10.1.0.2 tcp 9999",
  "eth0 192.168.20.2 tcp 9999",
  "enp6s19 192.168.20.2 tcp 9999",
  // Broadcast is not a routed address; nothing can be forwarded from it.
  "eth0 10.1.0.255 udp 9999",
  // Pods are not on a home interface: the Service, gateway and node address stay open.
  "vethab12 10.96.0.10 tcp 9999",
  "vethab12 100.122.209.125 tcp 9999",
  "vethab12 10.1.0.2 tcp 9999",
]

describe("guard.nft in a throwaway network namespace", () => {
  it("reaches every path when no rule is loaded, so a drop below is the rule's", () => {
    const seen = reach("none")
    for (const p of [...dropped, ...passed]) expect([p, seen[p]]).toEqual([p, 1])
  })

  it("drops every non-local address from the home and storage networks and port 8472", () => {
    const seen = reach(guard)
    for (const p of dropped) expect([p, seen[p]]).toEqual([p, 0])
  })

  it("passes the node's own addresses, broadcast and everything from the pod network", () => {
    const seen = reach(guard)
    for (const p of passed) expect([p, seen[p]]).toEqual([p, 1])
  })
})

describe("start.sh in a throwaway network namespace", () => {
  it("keeps the rule loaded and removes it on stop", () => {
    expect(run("start", guard)).toContain(
      "running table=1\nstopped exit=0 table=0",
    )
  })

  it("removes a rule after which the registry no longer answers, and exits with an error", () => {
    const result = run("start", dropEverything)
    expect(result).toContain("exited exit=1 table=0")
    expect(result).toContain("answered before the rule and not after")
  })

  it("exits with an error and loads nothing from a rule file that does not parse", () => {
    const bad = path.join(out, "bad.nft")
    fs.writeFileSync(bad, "table ip home_guard { chain x { nonsense } }\n")
    expect(run("start", bad)).toContain("exited exit=1 table=0")
  })
})

describe("the DaemonSet", () => {
  const docs = parseAllDocuments(
    fs.readFileSync(path.join(base, "daemonset.yaml"), "utf8"),
  ).map((d) => d.toJS())
  const pod = docs[0].spec.template.spec
  const container = pod.containers[0]

  it("runs on the host network, node-critical, with only NET_ADMIN and a read-only file system", () => {
    expect(pod.hostNetwork).toBe(true)
    expect(pod.priorityClassName).toBe("system-node-critical")
    expect(container.securityContext.readOnlyRootFilesystem).toBe(true)
    expect(container.securityContext.capabilities).toEqual({
      drop: ["ALL"],
      add: ["NET_ADMIN"],
    })
    expect(container.securityContext.privileged).toBeUndefined()
  })

  it("pins the image by digest and checks the table every 10 seconds", () => {
    expect(container.image).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(container.livenessProbe.exec.command).toEqual([
      "nft",
      "list",
      "table",
      "ip",
      "home_guard",
    ])
    expect(container.livenessProbe.periodSeconds).toBe(10)
  })

  it("mounts the ConfigMaps the kustomization generates", () => {
    const kustomization = parse(
      fs.readFileSync(path.join(base, "kustomization.yaml"), "utf8"),
    )
    const generated = kustomization.configMapGenerator.map(
      (g: { name: string }) => g.name,
    )
    for (const v of pod.volumes) expect(generated).toContain(v.configMap.name)
  })

  it("has a Flux Kustomization on the production overlay", () => {
    const flux = parseAllDocuments(
      fs.readFileSync(
        path.join(repo, "clusters", "production", "infrastructure.yaml"),
        "utf8",
      ),
    )
      .map((d) => d.toJS())
      .find((d) => d?.metadata?.name === "home-guard")
    expect(flux.spec.path).toBe("./infrastructure/production/home-guard")
    expect(fs.existsSync(path.join(repo, "infrastructure/production/home-guard/kustomization.yaml"))).toBe(true)
  })
})
