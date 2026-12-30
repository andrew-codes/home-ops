// Source: the ask that the NAS stops answering at its storage address from any
// network but the storage network, by a drop rule that is loaded by the deploy
// and run again at start-up, with a storage-verify line and a documented undo.
//
// The real playbooks run with the real nft in a container that has no outside
// network (testing/storage-guard). Only midclt is a stand-in. Needs Docker. The
// steps build on each other, in order.
import { spawnSync } from "node:child_process"
import path from "node:path"

const app = path.join(__dirname, "../../..")
const image = "home-ops/truenas-storage-guard-lab"
const lab = "/truenas/testing/storage-guard"
const storage = "192.168.20.1"
const storage6 = "2001:db8:20::1"
const main = "192.0.2.1"

const docker = (...args: string[]) => {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    stdout: result.stdout.trim(),
  }
}

let container = ""
const run = (command: string) => docker("exec", container, "sh", "-c", command)
const must = (command: string): string => {
  const result = run(command)
  if (result.status !== 0) throw new Error(`${command}: ${result.output}`)
  return result.stdout
}

// The playbooks run on the NAS itself, which here is the nas namespace.
const playbook = (file: string, options = "") =>
  run(
    `ip netns exec nas env PATH=${lab}:$PATH ANSIBLE_HOME=/tmp/ansible ANSIBLE_NOCOLOR=1 ` +
      `ansible-playbook -i localhost, /truenas/src/deploy/${file} ${options} ` +
      `-e ansible_connection=local -e ansible_python_interpreter=/usr/bin/python3 ` +
      `-e observability_host=192.0.2.2 -e truenas_iscsi_portal_ip=${main}`,
  )
const deploy = () => playbook("index.yml", "--tags storage-guard")

const writes = (): string[] =>
  run("cat /tmp/writes.log; rm -f /tmp/writes.log")
    .stdout.split("\n")
    .filter(Boolean)

const connect = (from: string, protocol: string, address: string) =>
  must(
    `ip netns exec ${from} python3 -I ${lab}/connect.py ${protocol} ${address}`,
  )

// A main-network device that asks which port holds the storage address, as any
// device does, in place of writing the hardware address by hand.
const askedByArp = () => {
  must(`ip -n probe neigh del ${storage} dev eth0`)
  const answer = connect("probe", "tcp", storage)
  const mac = must("ip netns exec nas cat /sys/class/net/enp3s0f1np1/address")
  must(
    `ip -n probe neigh replace ${storage} lladdr ${mac} dev eth0 nud permanent`,
  )
  return answer
}

// Every way in the lab: who sends, to which address of the NAS, and how.
const senders = {
  "the main network": "probe",
  "the storage network": "node",
  "a container on the NAS": "app",
  "the NAS itself": "nas",
}
const addresses = {
  "the storage address": storage,
  "the storage IPv6 address": storage6,
  "the main address": main,
}
const protocols = ["tcp", "udp", "ping"]

const reach = () =>
  Object.entries(senders).flatMap(([sender, namespace]) =>
    Object.entries(addresses).flatMap(([name, address]) =>
      protocols.map(
        (protocol) =>
          `${sender} to ${name} by ${protocol}: ${connect(namespace, protocol, address)}`,
      ),
    ),
  )

// The rule: the storage address is reached from the storage network and from
// the NAS itself only, and every other way in stays as it was.
const allOpen = Object.keys(senders).flatMap((sender) =>
  Object.keys(addresses).flatMap((name) =>
    protocols.map((protocol) => `${sender} to ${name} by ${protocol}: answer`),
  ),
)
const guarded = allOpen.map((line) =>
  /^(the main network|a container on the NAS) to the storage/.test(line)
    ? line.replace(/answer$/, "no answer")
    : line,
)

const linkLocal = () =>
  must(
    "ip -n nas -6 -o addr show dev enp3s0f0np0 scope link | awk '{print $4}' | cut -d/ -f1",
  )

const others = 'iifname != "enp3s0f0np0" iifname != "lo"'
const entry = {
  type: "COMMAND",
  command:
    "/usr/sbin/nft 'table inet storage_guard; delete table inet storage_guard; " +
    "table inet storage_guard { chain input { type filter hook input priority filter; policy accept; " +
    `${others} ip daddr ${storage} counter drop; ${others} ip6 daddr ${storage6} counter drop; }; }'`,
  when: "POSTINIT",
  enabled: true,
  timeout: 10,
  comment:
    "storage-guard: only the storage port reaches the storage address (home-ops apps/truenas)",
}

// Every table but the guard's own, with no counters.
const otherTables = () => must("ip netns exec nas nft -s list table inet other")
const guardTable = () =>
  run("ip netns exec nas nft -s list table inet storage_guard")

const passLine = `- only enp3s0f0np0 and lo reach ${storage} (storage guard loaded and run at start-up)`

describe("storage guard", () => {
  let untouched = ""

  beforeAll(() => {
    const build = docker(
      "build",
      "--label",
      "home-ops.test-run=kept",
      "-t",
      image,
      path.join(app, "testing/storage-guard"),
    )
    if (build.status !== 0) throw new Error(build.output)
    const start = docker(
      "run",
      "--detach",
      "--rm",
      "--network",
      "none",
      "--cap-add",
      "NET_ADMIN",
      "--cap-add",
      "SYS_ADMIN",
      "--security-opt",
      "apparmor=unconfined",
      "--volume",
      `${app}:/truenas:ro`,
      image,
      "sleep",
      "900",
    )
    if (start.status !== 0) throw new Error(start.output)
    container = start.stdout
    must(`${lab}/lab.sh`)
    must(
      `ip netns exec nas python3 ${lab}/listen.py 3260 445 >/dev/null 2>&1 &`,
    )
    must(
      `until ip netns exec nas python3 -I ${lab}/connect.py tcp ${storage} | grep -qx answer; do :; done`,
    )
    // Someone else's table, which the guard must leave alone.
    must(
      "ip netns exec nas nft 'add table inet other; add chain inet other input { type filter hook input priority 10; }; add rule inet other input tcp dport 9 drop'",
    )
    untouched = otherTables()
  }, 600_000)

  afterAll(() => {
    if (container) docker("rm", "--force", container)
  })

  it("closes the storage address to all but the storage network and the NAS, in one deploy", () => {
    expect(reach()).toEqual(allOpen)
    expect(askedByArp()).toBe("answer")
    // A link-local address answers on its own link only, so it needs no rule.
    expect(connect("probe", "ping", `${linkLocal()}%eth0`)).toBe("no answer")

    const result = deploy()

    expect(result.output).toContain(
      "storage guard: rules loaded, start-up command registered",
    )
    expect(result.status).toBe(0)
    expect(writes()).toEqual([
      expect.stringMatching(/^initshutdownscript\.create /),
    ])
    expect(JSON.parse(must("cat /tmp/startup.json"))).toEqual([
      { id: 1, script: "", ...entry },
    ])
    expect(reach()).toEqual(guarded)
    expect(askedByArp()).toBe("no answer")
    expect(otherTables()).toBe(untouched)
  }, 180_000)

  it("writes nothing on a second deploy", () => {
    const result = deploy()

    expect(result.output).toContain(
      "storage guard: rules already loaded, start-up command already registered",
    )
    expect(result.output).toMatch(/changed=0 /)
    expect(writes()).toEqual([])
  }, 120_000)

  // TrueNAS keeps no nftables rules across a reboot, and runs a start-up
  // command with `sh -c`.
  it("is set again by the start-up command after a reboot", () => {
    must("ip netns exec nas nft delete table inet storage_guard")
    expect(reach()).toEqual(allOpen)

    const [{ command }] = JSON.parse(must("cat /tmp/startup.json"))
    const boot = docker(
      "exec",
      container,
      "ip",
      "netns",
      "exec",
      "nas",
      "sh",
      "-c",
      command,
    )

    expect(boot.output).toBe("")
    expect(reach()).toEqual(guarded)
  }, 120_000)

  it("corrects a start-up command that was switched off", () => {
    must(`sed -i 's/"enabled": true/"enabled": false/' /tmp/startup.json`)

    const result = deploy()

    expect(result.output).toContain(
      "storage guard: rules already loaded, start-up command corrected",
    )
    expect(writes()).toEqual([
      expect.stringMatching(/^initshutdownscript\.update 1 /),
    ])
    expect(JSON.parse(must("cat /tmp/startup.json"))[0].enabled).toBe(true)
  }, 120_000)

  it("passes storage-verify while the guard holds", () => {
    const result = playbook("storage-verify.yml")

    expect(result.output).toContain(`PASS ${passLine}`)
    expect(result.output).not.toContain("FAIL - ")
    expect(result.status).toBe(0)
  }, 120_000)

  it("fails storage-verify after the documented undo, which opens the address again", () => {
    must("ip netns exec nas nft delete table inet storage_guard")
    must("rm /tmp/startup.json")

    const result = playbook("storage-verify.yml")

    expect(result.output).toContain(`FAIL ${passLine}`)
    expect(result.status).not.toBe(0)
    expect(reach()).toEqual(allOpen)
  }, 120_000)

  it("refuses, and changes nothing, when the storage port does not hold the address", () => {
    must(`ip -n nas addr del ${storage}/29 dev enp3s0f0np0`)

    const result = deploy()

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      `'enp3s0f0np0' does not hold ${storage}, so the storage guard was not set`,
    )
    expect(writes()).toEqual([])
    expect(guardTable().status).not.toBe(0)
  }, 120_000)
})
