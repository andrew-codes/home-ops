// Source: the ask that the NAS stops answering at its storage address from any
// network but the storage network, by a drop rule that is loaded by the deploy
// and run again at start-up, with a storage-verify line and a documented undo.
//
// The real playbooks run with the real nft in a container that has no outside
// network (testing/storage-guard). Only midclt is a stand-in. Needs Docker. The
// steps build on each other, in order.
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import path from "node:path"

const app = path.join(__dirname, "../../..")
const image = "home-ops/truenas-storage-guard-lab"
const lab = "/truenas/testing/storage-guard"
const storage = "192.168.20.1"
const storage6 = "2001:db8:20::1"
const main = "192.0.2.1"
const healthDir = "/mnt/tank/health"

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
// The variables the other tasks of the NAS need from the deploy wrapper.
const wrapperVars = `-e observability_host=192.0.2.2 -e truenas_iscsi_portal_ip=${main} -e health_dir=/mnt/tank/health`
const playbook = (file: string, options = "", vars = wrapperVars) =>
  run(
    `ip netns exec nas env PATH=${lab}:$PATH ANSIBLE_HOME=/tmp/ansible ANSIBLE_NOCOLOR=1 ` +
      `ansible-playbook -i localhost, /truenas/src/deploy/${file} ${options} ` +
      `-e ansible_connection=local -e ansible_python_interpreter=/usr/bin/python3 ${vars}`,
  )
// A run of the guard alone gets only the script's directory (scripts/deploy.ts).
const deploy = (directory = healthDir, options = "") =>
  playbook(
    "index.yml",
    `--tags storage-guard ${options}`,
    `-e health_dir=${directory}`,
  )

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
const marker = "home-ops storage-guard"
const tableComment = `comment "${marker}"`
const entryComment =
  "storage-guard: only the storage port reaches the storage address (home-ops apps/truenas)"
const scriptFor = (rules: string) =>
  [
    "# home-ops storage-guard start-up script (apps/truenas)",
    "# Written by the storage-guard deploy. The start-up command runs it only as written.",
    "entries=$(midclt call initshutdownscript.query) || exit 1",
    "printf '%s\\n' \"$entries\" | python3 -c " +
      "'import json, sys; a = json.load(sys.stdin); assert isinstance(a, list); " +
      'assert all(type(e["id"]) is int and isinstance(e["comment"], str) and all(isinstance(e[k], (str, type(None))) for k in ("command", "script")) for e in a); ' +
      'f = [e for e in a if e["comment"].startswith("storage-guard") or any(w in (e[k] or "") for k in ("command", "script") for w in ("inet storage_guard", "storage-guard-"))]; ' +
      'print(json.dumps(f)); sys.exit(3 if [e["comment"] for e in f] not in ([], [sys.argv[1]]) else 0)\' ' +
      `'${entryComment}' >/dev/null || exit 1`,
    "tables=$(/usr/sbin/nft list tables) || exit 1",
    "old=",
    "if echo \"$tables\" | grep -qx 'table inet storage_guard'; then",
    "  table=$(/usr/sbin/nft -j list table inet storage_guard) || exit 1",
    "  handle=$(printf '%s\\n' \"$table\" | python3 -c " +
      '\'import json, sys; [t] = [o["table"] for o in json.load(sys.stdin)["nftables"] if "table" in o]; ' +
      'print(t["handle"]) if t.get("comment") == sys.argv[1] else sys.exit(3)\' ' +
      `'${marker}') || exit 1`,
    '  old="delete table inet handle $handle; "',
    "fi",
    `ip -o addr show dev enp3s0f0np0 to ${storage}/32 | grep -q . || exit 1`,
    `/usr/sbin/nft "$old"'create table inet storage_guard { ${tableComment}; ` +
      "chain prerouting { type filter hook prerouting priority raw; policy accept; " +
      `${rules}; }; }'`,
  ].join("\n")
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const pathOf = (text: string) =>
  `${healthDir}/storage-guard-${sha(text).slice(0, 12)}.sh`
const entryFor = (text: string) => ({
  type: "COMMAND",
  command:
    `[ "$(realpath -- ${pathOf(text)})" = ${pathOf(text)} ] && ` +
    `script=$(cat ${pathOf(text)}) && ` +
    `[ "$(printf '%s' "$script" | sha256sum)" = '${sha(text)}  -' ] || exit 1; sh -c "$script"`,
  when: "POSTINIT",
  enabled: true,
  timeout: 10,
  comment: entryComment,
})
const rules = `${others} ip daddr ${storage} counter drop; ${others} ip6 daddr ${storage6} counter drop`
const script = scriptFor(rules)
const scriptPath = pathOf(script)
const entry = entryFor(script)
const scripts = () =>
  must(
    `[ ! -e ${healthDir} ] || find ${healthDir} -name 'storage-guard-*' | sort`,
  )
    .split("\n")
    .filter(Boolean)

// Every table but the guard's own, with no counters.
const otherTables = () => must("ip netns exec nas nft -s list table inet other")
const guardTable = () =>
  run("ip netns exec nas nft -s list table inet storage_guard")

const verifyLine = (table: string, command: string, file = "ours") =>
  `- storage guard for ${storage}: table loaded and start-up command configured (read: table ${table}, script ${file}, command ${command})`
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
const boot = (
  command = entries().find((e) => e.comment === entryComment)!
    .command as string,
) =>
  docker("exec", container, "ip", "netns", "exec", "nas", "sh", "-c", command)
const dropTable = () =>
  must("ip netns exec nas nft delete table inet storage_guard")

const tableRecord = (): { comment?: string; handle: number } =>
  (
    JSON.parse(
      must("ip netns exec nas nft -j list table inet storage_guard"),
    ) as { nftables: { table?: { comment?: string; handle: number } }[] }
  ).nftables.find((o) => o.table)!.table!

// The steps of "Storage guard" in the README, "To undo it": read all three, stop
// when any is not the guard's, then delete whichever is there.
const undo = (configured = healthDir) => {
  const found = (
    JSON.parse(midclt("initshutdownscript.query").stdout) as Entry[]
  ).filter(
    (e) =>
      e.comment.startsWith("storage-guard") ||
      [e.command, e.script].some((text) =>
        /inet storage_guard|storage-guard-/.test(String(text)),
      ),
  )
  expect(found.map((e) => e.comment)).toEqual(
    found.length ? [entryComment] : [],
  )
  const tables = must("ip netns exec nas nft list tables").split("\n")
  let handle: number | undefined
  if (tables.includes("table inet storage_guard")) {
    const table = tableRecord()
    expect(table.comment).toBe(marker)
    handle = table.handle
  }
  const saved = String(found[0]?.command ?? "").match(/script=\$\(cat (\S+)\)/)
  const directories = new Set([
    must(`realpath -m -- ${configured}`),
    ...(saved ? [path.dirname(saved[1])] : []),
  ])
  const files = [...directories].flatMap((dir) => {
    expect(dir).toMatch(/^\/mnt\/[^/]+\/.+/)
    expect(must(`realpath -m -- ${dir}`)).toBe(dir)
    const directory = must(
      `find ${path.dirname(dir)} -maxdepth 1 -name ${path.basename(dir)} -printf '%y'`,
    )
    expect(["", "d"]).toContain(directory)
    if (!directory) return []
    return must(
      `find ${dir} -maxdepth 1 -name 'storage-guard-*.sh' -printf '%y %p\\n'`,
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        expect(line).toMatch(/^f /)
        const file = line.slice(2)
        expect(must(`head -n 1 ${file}`)).toBe(script.split("\n")[0])
        return file
      })
  })
  if (found.length) midclt("initshutdownscript.delete", String(found[0].id))
  if (handle) must(`ip netns exec nas nft delete table inet handle ${handle}`)
  files.forEach((file) => must(`rm ${file}`))
}

// Puts another's table under the guard's name right after the guard's command
// has made the nft call `after`: between what it read and what it writes.
const replaceAfter = (after: string) => {
  must("cp /usr/sbin/nft /usr/sbin/nft.real")
  must(
    `cat >/tmp/nft <<'EOF'
#!/bin/sh
/usr/sbin/nft.real "$@"; status=$?
if [ "$*" = "${after}" ] && [ -e /tmp/race ]; then
  mv /tmp/race /tmp/raced
  /usr/sbin/nft.real 'add table inet storage_guard; delete table inet storage_guard; table inet storage_guard { chain theirs { }; }'
fi
exit $status
EOF
chmod +x /tmp/nft; mv /tmp/nft /usr/sbin/nft; touch /tmp/race`,
  )
}
const restoreNft = () => must("mv /usr/sbin/nft.real /usr/sbin/nft")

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
    expect(must(`cat ${scriptPath}`)).toBe(script)
    expect(must(`stat -c '%U %a' ${healthDir} ${scriptPath}`)).toBe(
      "root 700\nroot 600",
    )
    expect(reach()).toEqual(guarded)
    expect(askedByArp()).toBe("no answer")
    expect(otherTables()).toBe(untouched)
    // No rule names a link-local address: the storage link still reaches the
    // storage port's, and another link does not, as before the guard.
    expect(connect("node", "ping", `${linkLocal()}%st0`)).toBe("answer")
    expect(connect("probe", "ping", `${linkLocal()}%eth0`)).toBe("no answer")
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
    // Run again, it replaces its own table.
    expect(boot().output).toBe("")
    expect(reach()).toEqual(guarded)
  }, 180_000)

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

  it("is removed by the documented undo, whole or half set, which leaves every other entry and table", () => {
    addEntry("someone else's start-up command")
    const gone = () => {
      expect(entries().map((e) => e.comment)).toEqual([
        "someone else's start-up command",
      ])
      expect(guardTable().status).not.toBe(0)
      expect(scripts()).toEqual([])
      expect(otherTables()).toBe(untouched)
    }

    // A script of an earlier guard, which no deploy removes.
    must(`cp ${scriptPath} ${healthDir}/storage-guard-000000000000.sh`)
    undo()
    gone()
    expect(reach()).toEqual(allOpen)
    const result = verify()
    expect(result.output).toContain(
      `FAIL ${verifyLine("absent", "absent", "absent")}`,
    )
    expect(result.status).not.toBe(0)

    // The table alone, as a failed registration leaves it.
    expect(deploy().status).toBe(0)
    midclt(
      "initshutdownscript.delete",
      String(entries().find((e) => e.comment === entryComment)!.id),
    )
    undo()
    gone()

    // The table alone with no script directory, as the guard that kept its
    // checks in the start-up command left it.
    expect(deploy().status).toBe(0)
    midclt(
      "initshutdownscript.delete",
      String(entries().find((e) => e.comment === entryComment)!.id),
    )
    must(`rm -r ${healthDir}`)
    undo()
    gone()

    // The start-up command alone, as a reboot that did not load it leaves it.
    expect(deploy().status).toBe(0)
    dropTable()
    undo()
    gone()
    writes()
  }, 300_000)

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

  // Source: the deploy whose start-up command the NAS refused as too long left
  // the rules loaded and no start-up command, and the next deploy starts there.
  it("takes over today's state: the rules loaded and ours, and no start-up command registered", () => {
    midclt(
      "initshutdownscript.delete",
      String(entries().find((e) => e.comment === entryComment)!.id),
    )
    must(`rm ${scriptPath}`)
    writes()
    const loaded = tableRecord()

    const result = deploy()

    expect(result.output).toContain(
      "storage guard: rules already loaded, start-up command registered",
    )
    expect(result.status).toBe(0)
    expect(writes()).toEqual([
      expect.stringMatching(/^initshutdownscript\.create /),
    ])
    expect(tableRecord()).toEqual(loaded)
    expect(must(`cat ${scriptPath}`)).toBe(script)
    dropTable()
    expect(boot().output).toBe("")
    expect(reach()).toEqual(guarded)
  }, 180_000)

  // Source: a start-up command that runs a file must be shown to load nothing
  // when the file is missing, changed or not yet mounted.
  it.each([
    [
      "missing",
      `mv ${scriptPath} /tmp/kept-script`,
      `mv /tmp/kept-script ${scriptPath}`,
      "absent",
    ],
    [
      "changed",
      `cp -p ${scriptPath} /tmp/kept-script; echo true >>${scriptPath}`,
      `cp -p /tmp/kept-script ${scriptPath}`,
      "changed",
    ],
    [
      "on a pool that is not mounted",
      "mv /mnt/tank /mnt/unmounted",
      "mv /mnt/unmounted /mnt/tank",
      "absent",
    ],
  ])(
    "loads nothing at start-up when the script is %s",
    (_, breakIt, mend, state) => {
      dropTable()
      must(breakIt)

      const booted = boot()
      const table = guardTable().status
      const verified = verify()
      must(mend)

      expect(booted.status).not.toBe(0)
      expect(table).not.toBe(0)
      expect(verified.output).toContain(
        `FAIL ${verifyLine("absent", "ours", state)}`,
      )
      expect(boot().status).toBe(0)
      expect(reach()).toEqual(guarded)
    },
    180_000,
  )

  it("writes its own script again when it was changed", () => {
    must(`echo true >>${scriptPath}`)

    const result = deploy()

    expect(result.status).toBe(0)
    expect(must(`cat ${scriptPath}`)).toBe(script)
    expect(writes()).toEqual([])
  }, 120_000)

  it.each([
    ["file that is not the guard's", `echo 'echo theirs' >${scriptPath}`],
    [
      "link to the guard's own text",
      `cp ${scriptPath}.kept /tmp/linked; ln -sf /tmp/linked ${scriptPath}`,
    ],
  ])(
    "leaves a %s at the script's path",
    (_, put) => {
      must(`cp -p ${scriptPath} ${scriptPath}.kept`)
      must(put)
      const found = () =>
        must(`stat -c '%F %N' ${scriptPath}; cat ${scriptPath}`)
      const theirs = found()

      const result = deploy()
      const verified = verify()

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("uses its name")
      expect(writes()).toEqual([])
      expect(found()).toBe(theirs)
      const before = [entries(), tableRecord()]
      expect(undo).toThrow()
      expect([entries(), tableRecord()]).toEqual(before)
      expect(verified.output).toContain(
        `FAIL ${verifyLine("ours", "ours", "not ours")}`,
      )
      must(`mv -f ${scriptPath}.kept ${scriptPath}`)
    },
    180_000,
  )

  // Source: TrueNAS 27.0.1 refuses a start-up command over 1024 characters and a
  // comment over 255, and it refused one only after the rules were loaded.
  it.each([
    ["command", 1024],
    ["comment", 255],
  ])(
    "has a stand-in that refuses a %s over %i characters",
    (field, limit) => {
      const create = (length: number) =>
        midclt(
          "initshutdownscript.create",
          JSON.stringify({
            type: "COMMAND",
            command: "true",
            when: "POSTINIT",
            comment: "another",
            [field]: "x".repeat(length),
          }),
        )
      const before = entries()

      const refused = create(limit + 1)

      expect(refused.status).not.toBe(0)
      expect(refused.output).toContain(
        `data.${field}: String should have at most ${limit} characters`,
      )
      expect(entries()).toEqual(before)
      const accepted = create(limit)
      expect(accepted.status).toBe(0)
      midclt(
        "initshutdownscript.delete",
        String(JSON.parse(accepted.stdout).id),
      )
      writes()
    },
    60_000,
  )

  it("changes nothing when TrueNAS would reject its start-up command", () => {
    dropTable()
    const long = `/mnt/tank/${Array(4).fill("d".repeat(230)).join("/")}`
    const before = entries()

    const result = deploy(long)

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "The storage guard was not set, and nothing changed: its start-up command is",
    )
    expect(writes()).toEqual([])
    expect(entries()).toEqual(before)
    expect(guardTable().status).not.toBe(0)
    expect(run(`test -e /mnt/tank/${"d".repeat(230)}`).status).not.toBe(0)
    expect(boot().status).toBe(0)
  }, 120_000)

  // Source: a deploy that stops part way leaves the start-up command that worked
  // able to work. A second IPv6 address on the storage port changes the rules.
  it("keeps the registered command runnable until TrueNAS accepts its replacement", () => {
    const added = "2001:db8:20::9"
    const next = scriptFor(
      `${rules}; ${others} ip6 daddr ${added} counter drop`,
    )
    must(`ip -n nas addr add ${added}/64 dev enp3s0f0np0 nodad`)
    must("touch /tmp/refuse-writes")

    const failed = deploy()
    must("rm /tmp/refuse-writes")
    dropTable()
    const booted = boot()

    expect(failed.output).toContain(
      "rules are loaded, but its start-up command could not be set",
    )
    expect(booted.status).toBe(0)
    expect(guardTable().stdout).not.toContain(added)
    expect(reach()).toEqual(guarded)

    const retried = deploy()

    expect(retried.status).toBe(0)
    expect(entries().map((e) => e.command)).toContain(entryFor(next).command)
    // The earlier script stays, for a command that another run may register.
    expect(scripts()).toEqual([scriptPath, pathOf(next)].sort())
    expect(boot(entry.command).status).toBe(0)
    must(`ip -n nas addr del ${added}/64 dev enp3s0f0np0`)
    expect(deploy().status).toBe(0)
    writes()
  }, 300_000)

  // Source: a directory setting that ends in a slash is a valid one.
  it("keeps the registered command runnable when the directory setting ends in a slash", () => {
    const result = deploy(`${healthDir}/`)

    expect(result.status).toBe(0)
    expect(scripts()).toContain(scriptPath)
    dropTable()
    expect(boot().status).toBe(0)
    expect(reach()).toEqual(guarded)
    expect(deploy().status).toBe(0)
    writes()
  }, 180_000)

  // Source: a guard setting that cannot be used fails only the guard's line,
  // and root reads nothing outside the pools for it.
  it.each(["", "/etc/guard", "/mnt/tank/out/guard"])(
    "fails storage-verify on the guard alone when the script's directory is '%s'",
    (directory) => {
      // Under a pool by name only: the link leads to /etc.
      must("ln -sfn /etc /mnt/tank/out")
      const result = playbook(
        "storage-verify.yml",
        "",
        `-e observability_host=192.0.2.2 -e truenas_iscsi_portal_ip=${main} -e health_dir=${directory}`,
      )

      expect(result.output).toContain(
        `FAIL ${verifyLine("ours", "ours", "unreadable")}`,
      )
      expect(result.output).toContain("PASS - enp3s0f0np0 link is up")
      expect(result.output).toContain("1 of 9 storage network checks failed")
      expect(result.output).toMatch(
        /TASK \[Look at the start-up script\] \*+\nskipping:/,
      )
    },
    120_000,
  )

  // Source: the script's directory is on a pool dataset, wherever links lead.
  it("writes nothing when a link takes the script's directory off the pools", () => {
    must("ln -sfn /etc /mnt/tank/out")

    const result = deploy("/mnt/tank/out/guard")

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("script unreadable")
    expect(writes()).toEqual([])
    expect(run("test -e /etc/guard").status).not.toBe(0)
    must("rm /mnt/tank/out")
  }, 120_000)

  // Source: a directory set through a link is used where the link leads, and
  // the documented undo finds it there, also after the link moved.
  it("registers the resolved directory through a link, and the undo finds it", () => {
    const ours = () => entries().find((e) => e.comment === entryComment)
    midclt("initshutdownscript.delete", String(ours()!.id))
    must("ln -sfn /mnt/tank/health /mnt/tank/via")

    const result = deploy("/mnt/tank/via")

    expect(result.output).toContain("start-up command registered")
    expect(ours()?.command).toBe(entry.command)
    must(
      "mkdir /mnt/tank/elsewhere && ln -sfn /mnt/tank/elsewhere /mnt/tank/via",
    )
    undo("/mnt/tank/via")
    expect(ours()).toBeUndefined()
    expect(guardTable().status).not.toBe(0)
    expect(scripts()).toEqual([])
    must("rm /mnt/tank/via && rmdir /mnt/tank/elsewhere")
    expect(deploy().status).toBe(0)
    writes()
  }, 180_000)

  it("loads nothing at start-up when a link now takes the script off the pools", () => {
    dropTable()
    must(`mv ${healthDir} /tmp/moved && ln -s /tmp/moved ${healthDir}`)

    const booted = boot()
    const loaded = guardTable().status === 0
    must(`rm ${healthDir} && mv /tmp/moved ${healthDir}`)

    expect(booted.status).not.toBe(0)
    expect(loaded).toBe(false)
    expect(boot().status).toBe(0)
  }, 120_000)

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
      `-e health_dir=${healthDir}`,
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

  // nft prints a comment unescaped, so this table's listing has a line that
  // reads exactly as the guard's own comment does.
  it("leaves a table whose comment only shows the guard's on a line of its own", () => {
    const comment = `${marker}"\nand more`
    const load = JSON.stringify({
      nftables: [
        {
          add: {
            table: { family: "inet", name: "storage_guard", comment },
          },
        },
      ],
    })
    must(`cat >/tmp/theirs.json <<'EOF'\n${load}\nEOF`)
    must("ip netns exec nas nft -j -f /tmp/theirs.json")
    const theirs = guardTable().stdout
    expect(theirs.split("\n")[1].trim()).toBe(tableComment)
    const before = tableRecord()

    const result = deploy()
    const booted = boot()

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("uses its name")
    expect(writes()).toEqual([])
    expect(booted.status).not.toBe(0)
    expect(tableRecord()).toEqual(before)
    expect(guardTable().stdout).toBe(theirs)
    expect(verify().output).toContain(`FAIL ${verifyLine("not ours", "ours")}`)
    dropTable()
  }, 120_000)

  it.each([
    ["has the guard's name", { comment: "storage-guard: an older one" }],
    [
      "acts on the guard's table",
      { command: "nft delete table inet storage_guard" },
    ],
    ["runs the guard's script", { command: `sh ${scriptPath}` }],
    [
      "names the guard's script as its script file",
      { type: "SCRIPT", command: "", script: scriptPath },
    ],
  ])(
    "writes and loads nothing when a second start-up command %s",
    (_, other) => {
      midclt(
        "initshutdownscript.create",
        JSON.stringify({
          type: "COMMAND",
          command: "true",
          when: "POSTINIT",
          enabled: true,
          timeout: 10,
          comment: "another",
          ...other,
        }),
      )
      writes()
      const added = entries().at(-1)!.id

      const result = deploy()
      const booted = boot()

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("uses its name")
      expect(booted.status).not.toBe(0)
      expect(writes()).toEqual([])
      expect(guardTable().status).not.toBe(0)
      midclt("initshutdownscript.delete", String(added))
      writes()
    },
    120_000,
  )

  // A row that lacks what it is judged or changed by must not read as no
  // command, or as ours.
  it.each([
    "not json",
    "{}",
    "[{}]",
    JSON.stringify([{ comment: entryComment, command: "true" }]),
  ])(
    "reads a start-up command reply of %s as unreadable",
    (reply) => {
      const command = entries().find((e) => e.comment === entryComment)!
      must(`echo '${reply}' >/tmp/garbled-reads`)

      const result = deploy()
      const verified = verify()
      const booted = boot(command.command as string)
      must("mv /tmp/garbled-reads /tmp/garbled-done")

      expect(result.output).toContain("its state could not be read")
      expect(writes()).toEqual([])
      expect(booted.status).not.toBe(0)
      expect(guardTable().status).not.toBe(0)
      expect(verified.output).toContain(
        `FAIL ${verifyLine("absent", "unreadable")}`,
      )
    },
    120_000,
  )

  it("loads nothing at start-up when the query fails, whatever it printed", () => {
    const saved = entries().find((e) => e.comment === entryComment)!
    must("echo '[]' >/tmp/garbled-reads; touch /tmp/refuse-reads")

    const booted = boot(saved.command as string)
    must("mv /tmp/garbled-reads /tmp/garbled-done; rm /tmp/refuse-reads")

    expect(booted.status).not.toBe(0)
    expect(guardTable().status).not.toBe(0)
  }, 120_000)

  // The command reads whose the table is and writes afterwards. A table that
  // takes the name in between was never read, so it must survive.
  it.each([
    ["appeared", "list tables", false],
    ["was replaced", "-j list table inet storage_guard", true],
  ])(
    "keeps another's table that %s after the guard read the name",
    (_, after, loaded) => {
      if (loaded) expect(boot().status).toBe(0)
      replaceAfter(after)

      const booted = boot()
      restoreNft()

      expect(booted.status).not.toBe(0)
      expect(guardTable().output).toContain("chain theirs")
      expect(guardTable().output).not.toContain("drop")
      dropTable()
    },
    120_000,
  )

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
