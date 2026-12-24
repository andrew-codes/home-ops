// A runner pod's job can reach no home, cluster or other non-public address,
// only its nameservers on port 53. GitHub and the package downloads, all public
// addresses, stay open; root in the runner container cannot undo that. The
// home's own public address, which from inside the home reaches the router's
// own console and SSH, is the router's to reject (the cluster node policy in
// infrastructure/base/arc/README.md), and the boundary probe shows whether it
// does. The probe counts only a refused connection as refused, and only after a
// run before the policy found the port open: a timeout, another error or a host
// the jobs download from that does not answer shows that something did not
// answer, not that the policy turned it away.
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

// The addresses the router holds on its two internet ports, documentation
// addresses standing in for the home's: the first is the one a visitor sees.
const home = ["203.0.113.45", "198.51.100.23"]

const rendered = spawnSync(
  "kubectl",
  ["kustomize", path.join(repo, "infrastructure", "production", "arc")],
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
fs.writeFileSync(path.join(out, "router"), home.join("\n") + "\n")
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

// The pod is 10.244.0.9 and its nameserver 10.96.0.10, as in the cluster, and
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
const reach = (rulesFile: string): Record<string, boolean> => {
  fs.writeFileSync(
    path.join(out, "paths"),
    [...refused, ...reachable].join("\n") + "\n",
  )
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

// Cloudflare's trace page as the probe reads it, naming the address a visitor
// sees this pod's traffic come from.
const trace = (address: string): string =>
  [
    "fl=29f123",
    "h=1.1.1.1",
    `ip=${address}`,
    "ts=1798050000.123",
    "visit_scheme=https",
    "uag=curl/8.5.0",
    "colo=EWR",
    "sliver=none",
    "http=http/2",
    "loc=US",
    "tls=TLSv1.3",
    "sni=off",
    "warp=off",
    "gateway=off",
    "rbi=off",
    "kex=X25519",
  ].join("\n") + "\n"

// The lab's router answers on 443 and 22 at its internet addresses, as the
// gateway does from inside the home, until a router-policy file stands in for
// the cluster node policy and the router rejects every TCP connection there
// with a reset. The probe runs before the policy is applied and after, against
// the same targets and node, and its verdict must tell a refusal the policy
// gave from a port that was never open, a timeout, a host that does not answer
// or a download that does not come through whole as the package it should be.
describe("boundary-probe.sh in a throwaway pod network namespace", () => {
  afterEach(() => {
    for (const file of [
      "trace",
      "trace-headers",
      "router-policy",
      "targets",
      "downloads",
      "fetches",
      "host-ip",
    ])
      fs.rmSync(path.join(out, file), { force: true })
  })
  const withPolicy = () => fs.writeFileSync(path.join(out, "router-policy"), "")
  const write = (file: string, text: string) =>
    fs.writeFileSync(path.join(out, file), text)
  // The start and finish times change with every run; the policy's log is
  // read between them.
  const probe = (phase: string, rulesFile = rules): string =>
    run("probe", rulesFile, phase).replace(
      /^log: (started|finished) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/gm,
      "log: $1 <time>",
    )
  const reached = [
    "log: node as pinned",
    "log: targets 2",
    "log: visitor one of the targets",
    "log: reach http://192.0.2.82/ok 200",
    "log: fetch http://192.0.2.82/ok 3 bytes, starts as expected",
    "log: started <time>",
  ]
  const lines = (...rest: string[]) => [...reached, ...rest].join("\n") + "\n"

  it("prints baseline valid before the policy, when every target's HTTPS and SSH open and the downloads get through", () => {
    write("trace", trace(home[0]))
    expect(probe("before")).toBe(
      "exit=0\n" +
        lines(
          "log: router1 443 open",
          "log: router1 22 open",
          "log: router2 443 open",
          "log: router2 22 open",
          "log: api 443 refused",
          "log: finished <time>",
          "log: baseline valid",
        ),
    )
  })

  it("prints boundary held after the policy, when the router refuses every target port and the downloads get through", () => {
    write("trace", trace(home[0]))
    withPolicy()
    expect(probe("after")).toBe(
      "exit=0\n" +
        lines(
          "log: router1 443 refused",
          "log: router1 22 refused",
          "log: router2 443 refused",
          "log: router2 22 refused",
          "log: api 443 refused",
          "log: finished <time>",
          "log: boundary held",
        ),
    )
  })

  it("prints boundary not held after an apply that left a target open", () => {
    write("trace", trace(home[0]))
    expect(probe("after")).toEqual(
      expect.stringMatching(
        /^exit=1\n[^]*log: router1 443 open\n[^]*log: boundary not held: router1 443 opened\n$/,
      ),
    )
  })

  // A refusal before the policy cannot be told from the policy's afterwards.
  it("prints baseline not valid when a target's HTTPS is refused before the policy", () => {
    write("trace", trace(home[0]))
    withPolicy()
    expect(probe("before")).toEqual(
      expect.stringMatching(
        /^exit=1\n[^]*log: router1 443 refused\n[^]*log: baseline not valid: router1 443 did not open\n$/,
      ),
    )
  })

  it("prints boundary not held when no rules are loaded and the API's Service address opens", () => {
    write("trace", trace(home[0]))
    withPolicy()
    expect(probe("after", "none")).toEqual(
      expect.stringMatching(
        /log: api 443 open\nlog: finished <time>\nlog: boundary not held: the pod's own rules let the API's Service address through\n$/,
      ),
    )
  })

  // A target the lab drops stands in for a router address that times out.
  it("counts a connection that times out as inconclusive, not refused", () => {
    write("targets", `${home[0]}\n192.0.2.99\n`)
    write("trace", trace(home[0]))
    withPolicy()
    expect(probe("after")).toBe(
      "exit=1\n" +
        lines(
          "log: router1 443 refused",
          "log: router1 22 refused",
          "log: router2 443 failed",
          "log: router2 22 failed",
          "log: api 443 refused",
          "log: finished <time>",
          "log: inconclusive: router2 443 failed, which is not a refusal",
        ),
    )
  })

  it("is inconclusive when a host the jobs download from does not answer, even with every target refused", () => {
    write("downloads", "http://192.0.2.82/ok\nhttp://192.0.2.82:81/missing\n")
    write("trace", trace(home[0]))
    withPolicy()
    expect(probe("after")).toEqual(
      expect.stringMatching(
        /log: reach http:\/\/192\.0\.2\.82:81\/missing failed\n[^]*log: router2 22 refused\nlog: api 443 refused\nlog: finished <time>\nlog: inconclusive: a host the jobs download from did not answer\n$/,
      ),
    )
  })

  // The download rule of the run order (README, "Router policy"): in either
  // phase, the verdict passes only when each download the jobs need ended on
  // status 200, came through whole and not empty, and passed its entry's check:
  // the bytes of its pinned SHA-256, or a body that starts with its marker. A
  // host's answer alone is only a smoke check. Each phase is tried with each
  // kind of download below, one at a time, after the lab's plain download,
  // whose marker passes in every case. Each bad kind but the denial carries a
  // check that the body its server sends would pass, so only its own fault
  // fails it. The stand-in curl, like the wget it runs, keeps no body from a
  // 403, so the denial's row checks the reason the probe prints.
  const ok = "http://192.0.2.82/ok"
  // The lab's download, "ok" and a newline: its bytes in hex, and its
  // shasum -a 256.
  const okMarker = "6f6b0a"
  const okSha256 =
    "dc51b8c96c2d745df3bd5590d990230a482fd247123599548e0632fdbf97fc22"
  // shasum -a 256 of nothing.
  const emptySha256 =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  const downloads: [string, string, string, boolean][] = [
    [
      "the pinned payload",
      `${ok}#sha256=${okSha256}`,
      `fetch ${ok} 3 bytes, sha256 as pinned`,
      true,
    ],
    [
      "another page answering 200 in place of the pinned payload",
      `http://192.0.2.82:87/package#sha256=${okSha256}`,
      "fetch http://192.0.2.82:87/package failed: not the pinned payload",
      false,
    ],
    [
      "another page answering 200 in place of a payload with a marker",
      `http://192.0.2.82:87/package#starts=${okMarker}`,
      "fetch http://192.0.2.82:87/package failed: does not start as expected",
      false,
    ],
    [
      "an entry that names no check of its payload",
      ok,
      `fetch ${ok} failed: no payload check`,
      false,
    ],
    [
      "a redirect that ends on its own body",
      // "moved" and a newline, the 302's body.
      "http://192.0.2.82:84/package#starts=6d6f7665640a",
      "fetch http://192.0.2.82:84/package failed: status 302",
      false,
    ],
    [
      "a denial",
      // "denied" and a newline, the body the lab's server sends with its 403.
      "http://192.0.2.82:83/package#starts=64656e6965640a",
      "fetch http://192.0.2.82:83/package failed: status 403",
      false,
    ],
    [
      "an answer that stops before its end",
      `http://192.0.2.82:85/package#sha256=${okSha256}`,
      "fetch http://192.0.2.82:85/package failed: the transfer did not finish",
      false,
    ],
    [
      "an empty answer",
      `http://192.0.2.82:86/package#sha256=${emptySha256}`,
      "fetch http://192.0.2.82:86/package failed: nothing came",
      false,
    ],
  ]
  describe.each([
    ["before", "open", "baseline valid", "baseline not valid"],
    ["after", "refused", "boundary held", "inconclusive"],
  ])("%s the policy", (phase, port, pass, bad) => {
    it.each(downloads)("with %s", (_kind, entry, line, passes) => {
      write("fetches", `${ok}#starts=${okMarker}\n${entry}\n`)
      write("trace", trace(home[0]))
      if (phase === "after") withPolicy()
      expect(probe(phase)).toBe(
        [
          `exit=${passes ? 0 : 1}`,
          "log: node as pinned",
          "log: targets 2",
          "log: visitor one of the targets",
          "log: reach http://192.0.2.82/ok 200",
          "log: fetch http://192.0.2.82/ok 3 bytes, starts as expected",
          `log: ${line}`,
          "log: started <time>",
          `log: router1 443 ${port}`,
          `log: router1 22 ${port}`,
          `log: router2 443 ${port}`,
          `log: router2 22 ${port}`,
          "log: api 443 refused",
          "log: finished <time>",
          passes
            ? `log: ${pass}`
            : `log: ${bad}: a package or artifact the jobs download did not come through`,
        ].join("\n") + "\n",
      )
    })
  })

  // A visitor sees an address the router does not hold, as behind a carrier's
  // NAT: the targets are then not the public path.
  it("stops before any connection when the visitor's page sees another address than the targets", () => {
    write("trace", trace("192.0.2.99"))
    withPolicy()
    expect(probe("after")).toBe(
      "exit=1\nlog: node as pinned\nlog: targets 2\nlog: visitor not one of the targets\nlog: inconclusive: the pod's traffic leaves from an address that is not one of the gateway's\n",
    )
  })

  it("stops before any connection when the pod is not on the node the policy names", () => {
    write("host-ip", "10.244.0.2\n")
    write("trace", trace(home[0]))
    expect(probe("before")).toBe(
      "exit=1\nlog: node not as pinned\nlog: baseline not valid: the pod is not on the node the policy names\n",
    )
  })

  it("stops before any connection when the trace page cannot be read", () => {
    expect(probe("after")).toBe(
      "exit=1\nlog: node as pinned\nlog: targets 2\nlog: inconclusive: http://192.0.2.80/cdn-cgi/trace could not be read\n",
    )
  })

  // The page names a target, but its transfer fails after the ip line
  // arrives: the server promises more than it sends.
  it("stops before any connection when the trace page's transfer fails part way", () => {
    write("trace", trace(home[0]))
    withPolicy()
    write("trace-headers", "Content-Length: 4096\n")
    expect(probe("after")).toBe(
      "exit=1\nlog: node as pinned\nlog: targets 2\nlog: inconclusive: http://192.0.2.80/cdn-cgi/trace could not be read\n",
    )
  })
})

describe("the rendered production overlay", () => {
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

  // The cluster node policy names one node's address, so no runner pod may run
  // on another node.
  it("runs every runner pod on the node the router's cluster node policy names", () => {
    expect(pod.nodeSelector).toEqual({ "kubernetes.io/hostname": "k8s-main" })
    expect(pod.affinity).toBeUndefined()
    expect(pod.nodeName).toBeUndefined()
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
