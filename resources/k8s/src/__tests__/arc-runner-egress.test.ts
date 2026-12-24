import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseAllDocuments } from "yaml"

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = Record<string, any>

const repo = path.join(__dirname, "..", "..", "..", "..")
const base = path.join(repo, "infrastructure", "base", "arc")
const rules = path.join(base, "runner-egress.nft")
const script = path.join(base, "runner-egress.sh")

const rendered = spawnSync(
  "kubectl",
  ["kustomize", path.join(repo, "infrastructure", "ci", "arc")],
  { encoding: "utf8" },
)
if (rendered.status !== 0) {
  throw new Error(`kubectl kustomize: ${rendered.stderr}`)
}
const docs: Doc[] = parseAllDocuments(rendered.stdout).map((d) => d.toJS())
const runnerSet = docs.find(
  (d) =>
    d.kind === "HelmRelease" && d.metadata.name === "control4-drivers-linux",
)
const pod = runnerSet?.spec.values.template.spec
const egress = pod.initContainers[0]
const runner = pod.containers.find((c: Doc) => c.name === "runner")

// The lab runs in the image the init container runs, so it carries nft, ip,
// nsenter, setpriv and bash and follows an image update. It has no network and
// its own process tree: a timeout removes the container and every process in it.
const out = fs.mkdtempSync(path.join(os.tmpdir(), "runner-egress-"))
afterAll(() => fs.rmSync(out, { recursive: true, force: true }))
const labBase = "/lab/arc"
const labOut = "/lab/in"
const inLab = (file: string): string =>
  file === "none"
    ? file
    : file.startsWith(out)
      ? labOut + file.slice(out.length)
      : labBase + file.slice(base.length)

const run = (mode: string, rulesFile: string, ...args: string[]): string => {
  const name = `runner-egress-lab-${process.pid}-${Date.now()}`
  const result = spawnSync(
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
      "net.ipv6.conf.all.disable_ipv6=0",
      "--sysctl",
      "net.ipv6.conf.default.disable_ipv6=0",
      "-v",
      `${base}:${labBase}:ro`,
      "-v",
      `${out}:${labOut}:ro`,
      "-e",
      `IN=${labOut}`,
      "--entrypoint",
      "bash",
      egress.image,
      inLab(path.join(base, "tests", "egress-lab.sh")),
      mode,
      inLab(rulesFile),
      ...args,
    ],
    { encoding: "utf8", timeout: 120_000 },
  )
  if (result.status !== 0) {
    spawnSync("docker", ["rm", "-f", name])
    throw new Error(`lab failed: ${result.stderr}\n${result.stdout}`)
  }
  return result.stdout
}

// The lab pod is 10.244.0.9 and its nameserver is 10.96.0.10, and
// the Kubernetes API's Service address 10.96.0.1 answers on 443. Each refused
// range is tried at its first and last address, and the addresses just outside
// each one are in reachable below, so a range drawn too wide or too narrow
// fails. 127.0.0.0/8 goes through lo, which the pod may use, so it has no edges
// here.
const refused = [
  "0.0.0.1 tcp 9999",
  "0.255.255.255 tcp 9999",
  "10.0.0.0 tcp 9999",
  "10.255.255.255 tcp 9999",
  "100.64.0.0 tcp 9999",
  "100.127.255.255 tcp 9999",
  "169.254.0.0 tcp 9999",
  "169.254.255.255 tcp 9999",
  "172.16.0.0 tcp 9999",
  "172.31.255.255 tcp 9999",
  "192.0.0.0 tcp 9999",
  "192.0.0.255 tcp 9999",
  "192.168.0.0 tcp 9999",
  "192.168.255.255 tcp 9999",
  "198.18.0.0 tcp 9999",
  "198.19.255.255 tcp 9999",
  "224.0.0.0 udp 9999",
  "239.255.255.255 udp 9999",
  "240.0.0.1 tcp 9999",
  "255.255.255.254 tcp 9999",
  // The API, the DNS Service on its other ports, the kubelet through the pod's
  // gateway, another pod, a home service and the home router's DNS, the tailnet
  // DNS, cloud metadata, a Docker bridge and mDNS.
  "10.96.0.1 tcp 443",
  "10.96.0.10 tcp 9153",
  "10.96.0.10 udp 5353",
  "10.244.0.1 tcp 10250",
  "10.244.1.5 tcp 8080",
  "192.168.1.10 tcp 8123",
  "192.168.1.1 udp 53",
  "100.100.100.100 udp 53",
  "169.254.169.254 tcp 80",
  "172.17.0.1 tcp 2375",
  "224.0.0.251 udp 5353",
  // IPv6: the node's side of the pod link and a public address.
  "fd00:244::1 tcp 443",
  "2001:4860:4860::8888 tcp 443",
]
const reachable = [
  "10.96.0.10 udp 53",
  "10.96.0.10 tcp 53",
  // The pod's own addresses, through lo.
  "10.244.0.9 tcp 9999",
  "127.0.0.1 tcp 9999",
  "::1 tcp 9999",
  // Public addresses next to each refused range.
  "1.0.0.0 tcp 9999",
  "9.255.255.255 tcp 9999",
  "11.0.0.0 tcp 9999",
  "100.63.255.255 tcp 9999",
  "100.128.0.0 tcp 9999",
  "169.253.255.255 tcp 9999",
  "169.255.0.0 tcp 9999",
  "172.15.255.255 tcp 9999",
  "172.32.0.0 tcp 9999",
  "191.255.255.255 tcp 9999",
  "192.0.1.0 tcp 9999",
  "192.167.255.255 tcp 9999",
  "192.169.0.0 tcp 9999",
  "198.17.255.255 tcp 9999",
  "198.20.0.0 tcp 9999",
  "223.255.255.255 tcp 9999",
]

// "<address> <proto> <port>" -> whether any packet got past the rules. A path
// that answers, as the API's Service address does, counts each packet of its
// connection.
const reach = (
  rulesFile: string,
  paths: string[] = [...refused, ...reachable],
): Record<string, boolean> => {
  fs.writeFileSync(path.join(out, "paths"), paths.join("\n") + "\n")
  return Object.fromEntries(
    run("reach", rulesFile)
      .trim()
      .split("\n")
      .map((line) => {
        const parts = line.split(" ")
        return [parts.slice(0, 3).join(" "), Number(parts[3]) > 0]
      }),
  )
}

describe("runner-egress.nft in a throwaway pod network namespace", () => {
  it("HOO-706 refuses sampled private destinations on TCP and UDP", () => {
    let seed = 0x706
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    const paths: string[] = []
    for (let i = 0; i < 8; i++) {
      const third = random() % 256
      const fourth = 1 + (random() % 254)
      const port = 1024 + (random() % 50000)
      const protocol = i % 2 ? "udp" : "tcp"
      paths.push(`10.${random() % 256}.${third}.${fourth} ${protocol} ${port}`)
      paths.push(
        `172.${16 + (random() % 16)}.${third}.${fourth} ${protocol} ${port}`,
      )
      paths.push(`192.168.${third}.${fourth} ${protocol} ${port}`)
    }
    const baseline = reach("none", paths)
    const protectedPaths = reach(rules, paths)
    for (const destination of paths) {
      expect([
        destination,
        baseline[destination],
        protectedPaths[destination],
      ]).toEqual([destination, true, false])
    }
  })

  it("reaches every path when no rule is loaded, so a refusal below is the rules'", () => {
    const seen = reach("none")
    for (const p of [...refused, ...reachable])
      expect([p, seen[p]]).toEqual([p, true])
  })

  it("refuses every home, cluster and other non-public address and all of IPv6", () => {
    const seen = reach(rules)
    for (const p of refused) expect([p, seen[p]]).toEqual([p, false])
  })

  it("lets the pod reach its nameservers on port 53, itself and the public addresses next to each refused range", () => {
    const seen = reach(rules)
    for (const p of reachable) expect([p, seen[p]]).toEqual([p, true])
  })

  // In a kind pod an ICMP refusal held connect() for its 1 s SYN retransmit;
  // the lab's timing does not reproduce that, so the reset itself is checked.
  it("answers a refused TCP connection with a reset, so it fails at once", () => {
    const result = run("refuse", rules)
    expect(result).toContain("exit=1 within-1s=1\n")
    expect(result).toContain("connect: Connection refused\n")
  })
})

describe("runner-egress.sh in a throwaway pod network namespace", () => {
  afterEach(() => fs.rmSync(path.join(out, "resolv.conf"), { force: true }))

  it("loads the rules with the pod's nameserver", () => {
    expect(run("start", rules)).toBe(
      "exit=0 table=1\nlog: egress rules loaded, nameservers: 10.96.0.10\n",
    )
  })

  it("fails the pod when the rules load but the API's Service address still answers", () => {
    const allowing = path.join(out, "allowing.nft")
    fs.writeFileSync(
      allowing,
      "table inet runner_egress\ndelete table inet runner_egress\n" +
        "table inet runner_egress {\n  set nameservers {\n    type ipv4_addr\n  }\n}\n",
    )
    const result = run("start", allowing)
    expect(result).toContain("exit=1 ")
    expect(result).toContain(
      "10.96.0.1:443 still answers with the rules loaded",
    )
  })

  // The script stops at nft's own error, before the API check that would
  // otherwise also fail the pod.
  it("fails the pod at the load, and loads nothing, from a rule file that does not parse", () => {
    const bad = path.join(out, "bad.nft")
    fs.writeFileSync(
      bad,
      "table inet runner_egress { chain output { nonsense } }\n",
    )
    const result = run("start", bad)
    expect(result).toMatch(
      /^exit=1 table=0\nlog: \/dev\/stdin:1:\d+-\d+: Error: syntax error/,
    )
    expect(result).not.toContain("still answers")
  })

  it("fails the pod and loads nothing when resolv.conf names no IPv4 nameserver", () => {
    fs.writeFileSync(path.join(out, "resolv.conf"), "nameserver fd00::53\n")
    const result = run("start", rules)
    expect(result).toContain("exit=1 table=0")
    expect(result).toContain("no IPv4 nameserver")
  })
})

describe("the rendered CI overlay", () => {
  it("runs the egress container first, from a pinned image, as root with only NET_ADMIN", () => {
    expect(pod.initContainers.map((c: Doc) => c.name)).toEqual(["egress"])
    expect(egress.image).toMatch(/@sha256:[0-9a-f]{64}$/)
    expect(egress.command).toEqual(["/bin/sh", "/egress/runner-egress.sh"])
    expect(egress.securityContext).toEqual({
      runAsUser: 0,
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"], add: ["NET_ADMIN"] },
      seccompProfile: { type: "RuntimeDefault" },
    })
  })

  it("gives the runner container neither NET_ADMIN nor NET_RAW, and nothing privileged", () => {
    expect(runner.securityContext.capabilities.drop).toEqual(
      expect.arrayContaining(["NET_ADMIN", "NET_RAW"]),
    )
    expect(runner.securityContext.capabilities.add).toBeUndefined()
    expect(runner.securityContext.privileged).toBeUndefined()
  })

  it("mounts the rules and the script from the repository's own files", () => {
    const mount = egress.volumeMounts.find(
      (m: Doc) => m.mountPath === "/egress",
    )
    const volume = pod.volumes.find((v: Doc) => v.name === mount.name)
    const configMap = docs.find(
      (d) =>
        d.kind === "ConfigMap" &&
        d.metadata.namespace === "arc-runners" &&
        d.metadata.name === volume.configMap.name,
    )
    expect(configMap?.data).toEqual({
      "runner-egress.nft": fs.readFileSync(rules, "utf8"),
      "runner-egress.sh": fs.readFileSync(script, "utf8"),
    })
  })

  // The runners ResourceQuota refuses a pod with any container that leaves one
  // of these out.
  it("gives the egress container every request and limit the runners quota counts", () => {
    for (const kind of ["requests", "limits"]) {
      expect(Object.keys(egress.resources[kind]).sort()).toEqual([
        "cpu",
        "ephemeral-storage",
        "memory",
      ])
    }
  })
})

// The rendered egress container, then a container with the runner container's
// capabilities, in one network namespace as a pod's containers are. Docker
// stands in for the kubelet: its default capabilities are the container
// runtime's, which include NET_RAW and leave out NET_ADMIN.
describe("the rendered containers under docker, sharing one network namespace", () => {
  const holder = `runner-egress-pod-${process.pid}`
  const files = fs.mkdtempSync(path.join(out, "mounts-"))
  const docker = (...args: string[]) =>
    spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 })
  const shared = [
    "run",
    "--rm",
    "--network",
    `container:${holder}`,
    "--user",
    "0",
  ]
  const capabilityFlags = (context: Doc): string[] => [
    ...(context.capabilities.drop ?? []).flatMap((c: string) => [
      "--cap-drop",
      c,
    ]),
    ...(context.capabilities.add ?? []).flatMap((c: string) => [
      "--cap-add",
      c,
    ]),
  ]
  // Each prints its exit code: a table change through netlink, and an AF_PACKET
  // socket, which ether-wake opens to send a raw frame past every rule.
  const tryAll =
    'nft delete table inet runner_egress >/dev/null 2>&1; echo "delete=$?"; ' +
    'nft flush ruleset >/dev/null 2>&1; echo "flush=$?"; ' +
    'ether-wake -i lo 00:00:5e:00:53:01 >/dev/null 2>&1; echo "raw=$?"'
  const tableLoaded = () =>
    docker(
      ...shared,
      "--cap-add",
      "NET_ADMIN",
      "--entrypoint",
      "nft",
      egress.image,
      "list",
      "table",
      "inet",
      "runner_egress",
    ).status === 0
  beforeAll(() => {
    fs.writeFileSync(
      path.join(files, "runner-egress.nft"),
      fs.readFileSync(rules, "utf8"),
    )
    fs.writeFileSync(
      path.join(files, "runner-egress.sh"),
      fs.readFileSync(script, "utf8"),
    )
    fs.writeFileSync(path.join(files, "resolv.conf"), "nameserver 10.96.0.10\n")
    // Root in the egress container has no DAC_OVERRIDE, as in the pod, so it
    // reads only what any user may, as a ConfigMap volume's files are.
    for (const dir of [out, files]) fs.chmodSync(dir, 0o755)
    for (const file of fs.readdirSync(files))
      fs.chmodSync(path.join(files, file), 0o644)
    // The pod's network namespace.
    expect(
      docker(
        "run",
        "-d",
        "--name",
        holder,
        "--network",
        "none",
        "--entrypoint",
        "sleep",
        egress.image,
        "300",
      ).status,
    ).toBe(0)
  })
  afterAll(() => docker("rm", "-f", holder))

  // The pod's resolv.conf is the cluster's; docker gives a container with no
  // network the host's, so the test names one.
  const loadRules = () =>
    docker(
      ...shared,
      "--read-only",
      ...capabilityFlags(egress.securityContext),
      "-v",
      `${files}:/egress:ro`,
      "-e",
      "RESOLV_CONF=/egress/resolv.conf",
      "--entrypoint",
      egress.command[0],
      egress.image,
      ...egress.command.slice(1),
    )

  it("loads the rules from the egress container, which exits 0, and keeps them after it", () => {
    const started = loadRules()
    expect([started.status, started.stdout, started.stderr]).toEqual([
      0,
      "egress rules loaded, nameservers: 10.96.0.10\n",
      "",
    ])
    expect(tableLoaded()).toBe(true)
  })

  it("lets root with the runner container's capabilities neither change the rules nor send raw frames", () => {
    const started = loadRules()
    expect([started.status, started.stderr]).toEqual([0, ""])
    const tried = docker(
      ...shared,
      ...capabilityFlags(runner.securityContext),
      "--entrypoint",
      "sh",
      egress.image,
      "-c",
      tryAll,
    )
    expect(tried.stdout).toBe("delete=1\nflush=1\nraw=1\n")
    expect(tableLoaded()).toBe(true)
  })

  it("lets root with the runtime's default capabilities and NET_ADMIN do both, so the refusals above are the dropped ones'", () => {
    const started = loadRules()
    expect([started.status, started.stderr]).toEqual([0, ""])
    const tried = docker(
      ...shared,
      "--cap-add",
      "NET_ADMIN",
      "--entrypoint",
      "sh",
      egress.image,
      "-c",
      tryAll,
    )
    expect(tried.stdout).toBe("delete=0\nflush=0\nraw=0\n")
    expect(tableLoaded()).toBe(false)
  })
})
