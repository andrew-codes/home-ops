import { execFileSync } from "node:child_process"
import path from "node:path"
import { surveySession } from "../../../../../infrastructure/base/arc/isolation-job/router-session"
import { UnifiSession } from "../../../../../packages/unifi-client/src/session"
import { NODE, fakeController } from "../test-support/controller"
import { parseCiSources } from "../config"
import { run } from "../run"

const ISOLATION = path.resolve(
  __dirname,
  "../../../../../infrastructure/base/arc/isolation-job",
)

// The job's own printing, on what the reader gave it.
const printed = (survey: unknown): string[] =>
  execFileSync(
    "python3",
    [
      "-B",
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); import fields; " +
        "print('\\n'.join(fields.report(json.load(sys.stdin), fields.job.storage.read(fields.job.ROOT))))",
      ISOLATION,
    ],
    { input: JSON.stringify(survey), encoding: "utf8" },
  )
    .trim()
    .split("\n")

const config = {
  host: "router.example",
  username: "test",
  password: "test",
  macbook: "10.9.0.20",
  k8s: "10.9.0.10",
  nodeHost: NODE.address,
  nodeName: NODE.hostname,
  pin: "00".repeat(32),
}

// The read the isolation run's next attempt depends on: "also print a fixed
// accepted or refused for each isolation rule", "Evaluate every rule even after
// one is refused" and "no value, network name, address or raw error text".
// Network, settings and health field names are the ones the public go-unifi
// client lists.
test("judges every rule in one read and repeats nothing the router said", async () => {
  const controller = fakeController()
  expect(
    await run("apply", {
      session: controller.session,
      sources: parseCiSources({
        macbookIps: config.macbook,
        k8sIp: config.k8s,
      }),
      node: NODE,
      env: { UNIFI_CI: "apply" },
      out: () => undefined,
    }),
  ).toBe(true)
  const writes = controller.state.writes.length

  const usg = {
    key: "usg",
    upnp_enabled: false,
    upnp_nat_pmp_enabled: false,
  }
  const wan = {
    _id: "wan-1",
    name: "standin-wan-name",
    purpose: "wan",
    enabled: true,
    wan_networkgroup: "WAN",
    wan_type: "dhcp",
    wan_type_v6: "disabled",
  }
  const storage = {
    _id: "storage-1",
    name: "Storage",
    purpose: "vlan-only",
    enabled: true,
  }
  let settings: Array<Record<string, unknown>> = []
  let extra: Array<Record<string, unknown>> = []
  const requests: string[] = []
  const session = new UnifiSession(async ({ method, path: url }) => {
    requests.push(method)
    if (method !== "GET") throw new Error("unexpected write")
    let body: { meta?: unknown; data?: unknown }
    if (url.endsWith("/get/setting")) {
      body = { meta: { rc: "ok" }, data: settings }
    } else if (url.endsWith("/rest/portforward")) {
      body = { meta: { rc: "ok" }, data: [] }
    } else if (url.endsWith("/stat/health")) {
      body = {
        meta: { rc: "ok" },
        data: [{ subsystem: "wan", wan_ip: "8.8.8.8" }],
      }
    } else {
      const response =
        await controller.session.get<Record<string, unknown>>(url)
      body = response
      if (url.endsWith("/rest/networkconf")) {
        body = {
          meta: { rc: "ok" },
          data: [...(response.data as unknown[]), ...extra],
        }
      } else if (url.endsWith("/stat/sta")) {
        body = { ...response, meta: { rc: "ok" } }
      }
    }
    return { status: 200, headers: {}, body: JSON.stringify(body) }
  })

  settings = [usg, { key: "mgmt", x_ssh_password: "standin-settings-password" }]
  extra = [wan, storage]
  const good = await surveySession(session, config)
  expect(JSON.stringify(good)).not.toContain("standin-settings-password")
  const goodLines = printed(good)
  expect(goodLines).toEqual(
    expect.arrayContaining([
      "rule: router plan has nothing to change: accepted",
      "rule: router verification passes: accepted",
      "rule: UPnP and NAT-PMP are off: accepted",
      "rule: the WAN record is a plain IPv4 connection: accepted",
      "field: settings usg.upnp_enabled: present",
      "field: WAN network.wan_type: present",
      "exists: second WAN network: no",
    ]),
  )

  // Several things wrong at once: each rule still gets its own verdict.
  settings = [{ key: "usg", upnp_nat_pmp_enabled: false }]
  const { wan_type: _dropped, ...untyped } = wan
  extra = [
    { ...untyped, wan_type_v6: "dhcpv6" },
    { ...storage, ipv6_interface_type: "static" },
    { _id: "vpn-1", name: "standin-vpn-name", purpose: "remote-user-vpn" },
  ]
  const lines = printed(await surveySession(session, config))
  expect(lines).toEqual(
    expect.arrayContaining([
      "rule: settings rows are the expected ones: accepted",
      "rule: UPnP and NAT-PMP are off: missing",
      "rule: the WAN record is a plain IPv4 connection: missing",
      "rule: IPv6 is off on the WAN record: refused",
      "rule: IPv6 is off on the storage network: refused",
      "rule: every network purpose is supported: refused",
      "rule: one public WAN address: accepted",
      "rule: whole router check, reachability assumed: refused",
      "field: WAN network.wan_type: missing",
      "exists: VPN network: yes",
    ]),
  )
  for (const line of [...goodLines, ...lines]) {
    expect(line).not.toMatch(/standin|\d+\.\d+\.\d+\.\d+/)
  }
  // A flag stated on keeps its refusal although `usg` leaves a field out.
  settings = [{ key: "usg", upnp_enabled: true }]
  expect((await surveySession(session, config)).rules).toEqual(
    expect.arrayContaining([["UPnP and NAT-PMP are off", "refused"]]),
  )
  // A `upnp` row that says neither way is missing input, not a flag that is on.
  settings = [usg, { key: "upnp" }]
  expect((await surveySession(session, config)).rules).toEqual(
    expect.arrayContaining([["UPnP and NAT-PMP are off", "missing"]]),
  )
  expect(requests.every((method) => method === "GET")).toBe(true)
  expect(controller.state.writes).toHaveLength(writes)
})
