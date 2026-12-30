// Source: the ask that the NAS stops answering at its storage address from any
// network but the storage network, by a drop rule that is loaded by the deploy
// and run again at start-up, with a storage-verify line and a documented undo.
//
// The real playbooks run with the real nft in a container that has no outside
// network (testing/storage-guard). Only midclt is a stand-in. Needs Docker. The
// steps build on each other, in order.
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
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

const connect = (
  from: string,
  protocol: string,
  address: string,
  port = 3260,
) =>
  must(
    `ip netns exec ${from} python3 -I ${lab}/connect.py ${protocol} ${address} ${port}`,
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

// The app container's port 3260, published on every address of the NAS.
const published = () =>
  [
    ["main network", "probe"],
    ["storage network", "node"],
  ].flatMap(([sender, namespace]) =>
    [storage, storage6, main].map(
      (address) =>
        `${sender} to ${address}: ${connect(namespace, "tcp", address, 8080)}`,
    ),
  )

const linkLocal = () =>
  must(
    "ip -n nas -6 -o addr show dev enp3s0f0np0 scope link | awk '{print $4}' | cut -d/ -f1",
  )

const others = 'iifname != "enp3s0f0np0" iifname != "lo"'
const tableComment = 'comment "home-ops storage-guard"'
const entry = {
  type: "COMMAND",
  command:
    "tables=$(/usr/sbin/nft list tables) || exit 1; " +
    "if echo \"$tables\" | grep -qx 'table inet storage_guard'; " +
    "then /usr/sbin/nft list table inet storage_guard | sed -n 2p " +
    `| grep -qF '${tableComment}' || exit 1; fi; ` +
    `ip -o addr show dev enp3s0f0np0 to ${storage}/32 | grep -q . || exit 1; ` +
    "/usr/sbin/nft 'table inet storage_guard; delete table inet storage_guard; " +
    `table inet storage_guard { ${tableComment}; ` +
    "chain prerouting { type filter hook prerouting priority raw; policy accept; " +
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

const verifyLine = (table: string, command: string) =>
  `- storage guard for ${storage}: table loaded and start-up command configured (read: table ${table}, command ${command})`
const verify = () => playbook("storage-verify.yml")

type Entry = Record<string, unknown> & { id: number; comment: string }
const entries = (): Entry[] =>
  JSON.parse(must("cat /tmp/startup.json 2>/dev/null || echo '[]'"))
const midclt = (method: string, ...args: string[]) =>
  docker(
    "exec",
    container,
    "ip",
    "netns",
    "exec",
    "nas",
    `${lab}/midclt`,
    "call",
    method,
    ...args,
  )
const addEntry = (comment: string) =>
  midclt(
    "initshutdownscript.create",
    JSON.stringify({
      type: "COMMAND",
      command: "true",
      when: "POSTINIT",
      enabled: true,
      timeout: 10,
      comment,
    }),
  )

// What TrueNAS does at start-up: run the stored command with `sh -c`.
const boot = () => {
  const command = entries().find((e) => e.comment === entry.comment)!.command
  return docker(
    "exec",
    container,
    "ip",
    "netns",
    "exec",
    "nas",
    "sh",
    "-c",
    command as string,
  )
}
const dropTable = () =>
  must("ip netns exec nas nft delete table inet storage_guard")

// The steps of "Storage guard" in the README, "To undo it".
const undo = () => {
  const found = JSON.parse(midclt("initshutdownscript.query").stdout) as Entry[]
  const ours = found.filter((e) => e.comment === entry.comment)
  expect(ours).toHaveLength(1)
  midclt("initshutdownscript.delete", String(ours[0].id))
  expect(guardTable().output).toContain(tableComment)
  dropTable()
}

needsAnsible(describe, "docker")("storage guard", () => {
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
      // The lab turns on forwarding inside its own namespaces.
      "--security-opt",
      "systempaths=unconfined",
      "--security-opt",
      "apparmor=unconfined",
      "--volume",
      `${app}:/truenas:ro`,
      image,
      "sleep",
      "1800",
    )
    if (start.status !== 0) throw new Error(start.output)
    container = start.stdout
    must(`${lab}/lab.sh`)
    must(
      `ip netns exec nas python3 ${lab}/listen.py 3260 445 >/dev/null 2>&1 &`,
    )
    must(`ip netns exec app python3 ${lab}/listen.py 3260 >/dev/null 2>&1 &`)
    must(
      `until ip netns exec app python3 -I ${lab}/connect.py tcp 198.51.100.2 3260 | grep -qx answer; do :; done`,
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

  // The NAS deploy is held, so no run that did not ask for the guard writes it.
  it("is left out of a normal deploy and of the exposure tag", () => {
    const listed = (options: string) =>
      playbook("index.yml", `--list-tasks ${options}`).output

    expect(listed("")).not.toContain("Register the start-up command")
    expect(listed("--tags exposure")).not.toContain(
      "Register the start-up command",
    )
    expect(listed("--tags storage-guard")).toContain(
      "Register the start-up command",
    )
  }, 120_000)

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

  // A port that a container publishes rewrites the destination and forwards the
  // packet, as Docker does, so it never reaches the NAS's own input.
  it("keeps a published container port at the storage address to the storage network", () => {
    expect(published()).toEqual([
      `main network to ${storage}: no answer`,
      `main network to ${storage6}: no answer`,
      `main network to ${main}: answer`,
      `storage network to ${storage}: answer`,
      `storage network to ${storage6}: answer`,
      `storage network to ${main}: answer`,
    ])
    dropTable()
    expect(published()).toEqual(
      expect.arrayContaining([`main network to ${storage}: answer`]),
    )
    expect(published()).toEqual(
      expect.arrayContaining([`main network to ${storage6}: answer`]),
    )
    expect(boot().status).toBe(0)
  }, 120_000)

  // TrueNAS keeps no nftables rules across a reboot.
  it("is set again by the start-up command after a reboot", () => {
    dropTable()
    expect(reach()).toEqual(allOpen)

    expect(boot().output).toBe("")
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
    expect(entries()[0].enabled).toBe(true)
  }, 120_000)

  it("passes storage-verify while the guard holds", () => {
    const result = verify()

    expect(result.output).toContain(`PASS ${verifyLine("ours", "ours")}`)
    expect(result.output).not.toContain("FAIL - ")
    expect(result.status).toBe(0)
  }, 120_000)

  it("is removed by the documented undo, which leaves every other entry and table", () => {
    addEntry("someone else's start-up command")

    undo()

    expect(entries().map((e) => e.comment)).toEqual([
      "someone else's start-up command",
    ])
    expect(otherTables()).toBe(untouched)
    expect(reach()).toEqual(allOpen)
    const result = verify()
    expect(result.output).toContain(`FAIL ${verifyLine("absent", "absent")}`)
    expect(result.status).not.toBe(0)
    writes()
  }, 120_000)

  it("says the rules are live only when the start-up command cannot be set, and a second run finishes", () => {
    must("touch /tmp/refuse-writes")

    const failed = deploy()

    expect(failed.status).not.toBe(0)
    expect(failed.output).toContain(
      "rules are loaded, but its start-up command could not be set",
    )
    expect(reach()).toEqual(guarded)
    expect(entries()).toHaveLength(1)
    expect(verify().output).toContain(`FAIL ${verifyLine("ours", "absent")}`)

    must("rm /tmp/refuse-writes")
    const retried = deploy()

    expect(retried.output).toContain(
      "storage guard: rules already loaded, start-up command registered",
    )
    expect(entries().map((e) => e.comment)).toContain(entry.comment)
    writes()
  }, 180_000)

  it("fails storage-verify when only the table is gone", () => {
    dropTable()

    const result = verify()

    expect(result.output).toContain(`FAIL ${verifyLine("absent", "ours")}`)
    expect(result.status).not.toBe(0)
  }, 120_000)

  it("writes nothing when the start-up commands cannot be read", () => {
    must("touch /tmp/refuse-reads")

    const result = deploy()
    const verified = verify()
    must("rm /tmp/refuse-reads")

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("its state could not be read")
    expect(writes()).toEqual([])
    expect(guardTable().status).not.toBe(0)
    expect(verified.output).toContain(
      `FAIL ${verifyLine("absent", "unreadable")}`,
    )
  }, 120_000)

  // An extra variable outranks the one the play computes, so this is the real
  // play with a start-up command that fails when it runs.
  it("never registers a command that did not load", () => {
    const failing = JSON.stringify({
      truenas_storage_guard_entry: { ...entry, command: "false" },
    })
    const before = entries()

    const result = playbook(
      "index.yml",
      `--tags storage-guard -e '${failing.replace(/'/g, `'\\''`)}'`,
    )

    expect(result.status).not.toBe(0)
    expect(writes()).toEqual([])
    expect(entries()).toEqual(before)
  }, 120_000)

  it("leaves a table of the same name that is not the guard's", () => {
    must(
      "ip netns exec nas nft 'add table inet storage_guard; add chain inet storage_guard theirs; add rule inet storage_guard theirs tcp dport 9 drop'",
    )
    const theirs = guardTable().stdout

    const result = deploy()
    const booted = boot()

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("uses its name")
    expect(writes()).toEqual([])
    expect(booted.status).not.toBe(0)
    expect(guardTable().stdout).toBe(theirs)
    expect(verify().output).toContain(`FAIL ${verifyLine("not ours", "ours")}`)
    dropTable()
  }, 120_000)

  it("writes nothing when a second start-up command uses the guard's name", () => {
    addEntry("storage-guard: an older one")
    writes()

    const result = deploy()

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("uses its name")
    expect(writes()).toEqual([])
    expect(guardTable().status).not.toBe(0)
    expect(entries()).toHaveLength(3)
    midclt("initshutdownscript.delete", String(entries()[2].id))
    writes()
  }, 120_000)

  it("loads nothing, at start-up or by deploy, when the storage port does not hold the address", () => {
    must(`ip -n nas addr del ${storage}/29 dev enp3s0f0np0`)

    const booted = boot()
    const result = deploy()

    expect(booted.status).not.toBe(0)
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      `'enp3s0f0np0' does not hold ${storage}, so the storage guard was not set`,
    )
    expect(result.output).toContain("An earlier guard is left in place")
    expect(writes()).toEqual([])
    expect(guardTable().status).not.toBe(0)
  }, 120_000)
})
