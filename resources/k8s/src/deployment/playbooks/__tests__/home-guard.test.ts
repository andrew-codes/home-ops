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
const rendered = spawnSync(
  "kubectl",
  ["kustomize", path.join(repo, "infrastructure", "production", "home-guard")],
  { encoding: "utf8" },
)
if (rendered.status !== 0)
  throw new Error(`kubectl kustomize: ${rendered.stderr}`)
const docs = parseAllDocuments(rendered.stdout).map((d) => d.toJS())
const kind = (k: string) => docs.filter((d) => d.kind === k)
const ds = kind("DaemonSet")[0]
const pod = ds.spec.template.spec
const container = pod.containers[0]
const maps = Object.fromEntries(
  kind("ConfigMap").map((c) => [c.metadata.name, c.data]),
)
const mounted = (volume: string): Record<string, string> =>
  maps[
    pod.volumes.find((v: { name: string }) => v.name === volume).configMap.name
  ]

// The lab runs in the image the DaemonSet runs, so it carries nft, ip, nsenter and bash and
// follows an image update. It has no network and its own process tree: a timeout removes the
// container and every process in it.
const labImage = container.image
const guard = path.join(base, "guard.nft")
const dropEverything = path.join(base, "tests", "drop-everything.nft")

const out = fs.mkdtempSync(path.join(os.tmpdir(), "home-guard-"))
afterAll(() => fs.rmSync(out, { recursive: true, force: true }))

// Where the lab sees the guard's directory and the scratch directory.
const labBase = "/lab/home-guard"
const labOut = "/lab/out"
const inLab = (file: string): string =>
  file === "none"
    ? file
    : file.startsWith(out)
      ? labOut + file.slice(out.length)
      : labBase + file.slice(base.length)

const run = (mode: string, rules: string): string => {
  const name = `home-guard-lab-${process.pid}-${Date.now()}`
  const r = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--init",
      "--name",
      name,
      "--network",
      "none",
      // Root and these two capabilities exist inside this container only.
      "--cap-add",
      "NET_ADMIN",
      "--cap-add",
      "SYS_ADMIN",
      "--sysctl",
      "net.ipv4.ip_forward=1",
      "--sysctl",
      "net.ipv4.conf.all.rp_filter=0",
      "--sysctl",
      "net.ipv4.conf.default.rp_filter=0",
      "-v",
      `${base}:${labBase}:ro`,
      "-v",
      `${out}:${labOut}:ro`,
      "-e",
      `IN=${labOut}`,
      "--entrypoint",
      "bash",
      labImage,
      inLab(lab),
      mode,
      inLab(rules),
    ],
    { encoding: "utf8", timeout: 90_000 },
  )
  if (r.status !== 0) {
    spawnSync("docker", ["rm", "-f", name])
    throw new Error(`lab failed: ${r.stderr}\n${r.stdout}`)
  }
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
// 10.96.0.10 (port 80), node port 30080, tailnet gateway 100.122.209.125,
// unused home address 10.1.0.77, NAS storage address 192.168.20.1. The lab
// translates the Service and the node port to the pod address the way kube-proxy does.
const dropped = [
  "eth0 10.244.0.5 tcp 9999",
  "eth0 10.96.0.10 tcp 80",
  "eth0 100.122.209.125 tcp 9999",
  "eth0 10.1.0.77 tcp 9999",
  "eth0 192.168.20.1 tcp 9999",
  "enp6s19 10.244.0.5 tcp 9999",
  "enp6s19 192.168.20.1 tcp 9999",
  "eth0 10.1.0.2 udp 8472",
]
const passed = [
  "eth0 10.1.0.2 tcp 9999",
  // A node port is the node's own address; the translation to a pod comes after the guard.
  "eth0 10.1.0.2 tcp 30080",
  "eth0 192.168.20.2 tcp 9999",
  "enp6s19 192.168.20.2 tcp 9999",
  // Multicast is not a routed unicast address; the guard leaves it alone.
  "eth0 224.0.0.251 udp 9999",
  // Pods are not on a home interface: the Service, gateway and node address stay open.
  "vethab12 10.96.0.10 tcp 80",
  "vethab12 100.122.209.125 tcp 9999",
  "vethab12 10.1.0.2 tcp 9999",
]

describe("guard.nft in a throwaway network namespace", () => {
  it("reaches every path when no rule is loaded, so a drop below is the rule's", () => {
    const seen = reach("none")
    for (const p of [...dropped, ...passed])
      expect([p, seen[p]]).toEqual([p, 1])
  })

  it("drops every non-local address from the home and storage networks and port 8472", () => {
    const seen = reach(guard)
    for (const p of dropped) expect([p, seen[p]]).toEqual([p, 0])
  })

  it("passes the node's own addresses, node ports and everything from the pod network", () => {
    const seen = reach(guard)
    for (const p of passed) expect([p, seen[p]]).toEqual([p, 1])
  })
})

describe("start.sh in a throwaway network namespace", () => {
  it("keeps the rule loaded and removes it on stop", () => {
    expect(run("start", guard)).toContain(
      "running table=1 ready=1\nstopped exit=0 table=0 ready=0",
    )
  })

  // The captain's choice on the review of HOO-449 (guard recovery after a crash): lift a retained
  // table once when the first registry check fails, to tell a faulty old rule from a registry outage.
  it("lifts a table left by a forced exit that blocks the registry, then loads its own rule", () => {
    const result = run("start-retained", guard)
    expect(result).toContain("running table=1 ready=1")
    expect(result).toContain("lifting it to check again")
    expect(result).toContain("table at each registry check: 1 0 1 \n")
    expect(result).toContain(
      "rule loaded (registry answered before: yes, after: yes)",
    )
  })

  it("keeps a retained rule that lets the registry answer in effect through both checks", () => {
    const result = run("start-retained-healthy", guard)
    expect(result).toContain("running table=1 ready=1")
    expect(result).toContain("table at each registry check: 1 1 \n")
    expect(result).not.toContain("lifting it")
  })

  it("stops within 2 seconds when told to stop during the registry check", () => {
    expect(run("stop-during-check", guard)).toContain(
      "stopped exit=0 within-2s=1 table=0",
    )
  })

  it("removes the loaded rule when told to stop during the second registry check", () => {
    expect(run("stop-during-second-check", dropEverything)).toContain(
      "loaded table=1\nstopped exit=0 within-2s=1 table=0",
    )
  })

  it("clears a readiness marker left by an earlier run before it starts checking", () => {
    fs.writeFileSync(path.join(out, "ready"), "")
    expect(run("stop-during-check", guard)).toContain("during-check ready=0")
  })

  it("says so, and keeps its non-zero exit, when a rollback cannot remove the table", () => {
    const result = run("cleanup-fails", dropEverything)
    expect(result).toContain("exited exit=1 table=1")
    expect(result).toContain("rule could NOT be removed")
    expect(result).not.toContain("rule removed")
  })

  it("removes a rule after which the registry no longer answers, and exits with an error", () => {
    const result = run("start", dropEverything)
    expect(result).toContain("exited exit=1 table=0 ready=0")
    expect(result).toContain("answered before the rule and not after")
  })

  it("exits with an error and loads nothing from a rule file that does not parse", () => {
    const bad = path.join(out, "bad.nft")
    fs.writeFileSync(bad, "table ip home_guard { chain x { nonsense } }\n")
    expect(run("start", bad)).toContain("exited exit=1 table=0")
  })
})

describe("the rendered production overlay", () => {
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

  it("mounts the rule file and the script from the repository's own files", () => {
    expect(mounted("rules")["guard.nft"]).toBe(fs.readFileSync(guard, "utf8"))
    expect(mounted("guard")["start.sh"]).toBe(
      fs.readFileSync(path.join(base, "start.sh"), "utf8"),
    )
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

  it("is not ready, and not under liveness, until startup has loaded the rule", () => {
    expect(container.startupProbe.exec.command).toEqual([
      "test",
      "-e",
      "/dev/home-guard-ready",
    ])
    expect(container.readinessProbe.exec.command.join(" ")).toContain(
      "/dev/home-guard-ready",
    )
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
  })

  // The pinned image, read-only, with only NET_ADMIN, on its own network namespace
  // (docker's, never the host's), with the rendered files mounted. Docker stands
  // in for the kubelet: probes and restart policy are not run.
  describe("the pinned image under docker", () => {
    const name = `home-guard-test-${process.pid}`
    const files = fs.mkdtempSync(path.join(out, "mounts-"))
    const write = (dir: string, data: Record<string, string>) => {
      fs.mkdirSync(path.join(files, dir))
      for (const [f, content] of Object.entries(data))
        fs.writeFileSync(path.join(files, dir, f), content)
    }
    const docker = (...args: string[]) =>
      spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 })
    afterAll(() => docker("rm", "-f", name))

    it("completes startup, loads the table, and exits 0 on termination", () => {
      write("rules", mounted("rules"))
      write("guard", mounted("guard"))
      const started = docker(
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--user",
        "0",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "-v",
        `${path.join(files, "rules")}:/rules:ro`,
        "-v",
        `${path.join(files, "guard")}:/guard:ro`,
        // A pod's command replaces the image's entrypoint, as docker's does.
        "--entrypoint",
        container.command[0],
        container.image,
        ...container.command.slice(1),
      )
      expect(started.status).toBe(0)
      let ready = false
      for (let i = 0; i < 40 && !ready; i++) {
        ready =
          docker("exec", name, "test", "-e", "/dev/home-guard-ready").status ===
          0
        if (!ready) spawnSync("sleep", ["0.5"])
      }
      expect(ready).toBe(true)
      expect(
        docker("exec", name, "nft", "list", "table", "ip", "home_guard").status,
      ).toBe(0)

      // The liveness probe fails when the table is gone; a restart then loads it again.
      expect(
        docker("exec", name, "nft", "delete", "table", "ip", "home_guard")
          .status,
      ).toBe(0)
      docker("restart", "-t", "5", name)
      let back = false
      for (let i = 0; i < 40 && !back; i++) {
        back =
          docker("exec", name, "nft", "list", "table", "ip", "home_guard")
            .status === 0
        if (!back) spawnSync("sleep", ["0.5"])
      }
      expect(back).toBe(true)

      docker("stop", "-t", "5", name)
      expect(
        docker(
          "inspect",
          name,
          "--format",
          "{{.State.ExitCode}}",
        ).stdout.trim(),
      ).toBe("0")
    })
  })
})
