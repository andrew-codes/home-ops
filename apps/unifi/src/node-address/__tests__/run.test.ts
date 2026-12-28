import type { UnifiSession } from "@ha/unifi-client"

import { run } from "../run"

// Intent: HOO-529 part form-cluster. unifi:node-address-apply reserves, in the router, the address
// in each node's 1Password item for that node, and writes only with UNIFI_NODE_ADDRESS=apply.
// The addresses and names below are made up: the real ones never enter the repository.
const BASE = "/proxy/network/api/s/default"

type Known = Record<string, unknown>

/** An in-memory controller: the three reads the run makes, and the reservation write. */
const controller = (
  known: Known[],
  online: Known[] = [],
  version = "11.1.61",
) => {
  const writes: Array<{ path: string; body: Known }> = []
  const session = {
    get: async (path: string) => {
      switch (path) {
        case `${BASE}/stat/sysinfo`:
          return { data: [{ version }] }
        case `${BASE}/rest/user`:
          return { data: known }
        case `${BASE}/stat/sta`:
          return { data: online }
        case `${BASE}/rest/networkconf`:
          return {
            data: [
              { _id: "lan", name: "Default", ip_subnet: "192.0.2.1/24" },
              { _id: "iot", name: "IoT", ip_subnet: "198.51.100.1/24" },
            ],
          }
      }
      throw new Error(`unexpected GET ${path}`)
    },
    put: async (path: string, body: Known) => {
      writes.push({ path, body })
      const record = known.find((client) => path.endsWith(`/${client._id}`))
      Object.assign(record ?? {}, body)
      return { data: [] }
    },
  }
  return { writes, session: session as unknown as UnifiSession }
}

const nodes = [
  { hostname: "pve-next", address: "192.0.2.5" },
  { hostname: "node-b", address: "192.0.2.6" },
]
const pveNext = {
  _id: "c1",
  mac: "aa:bb:cc:00:00:01",
  name: "pve-next",
  use_fixedip: true,
  fixed_ip: "192.0.2.5",
  network_id: "lan",
}
const nodeB = { _id: "c2", mac: "aa:bb:cc:00:00:02", hostname: "NODE-B" }

const runWith = async (
  known: Known[],
  env: NodeJS.ProcessEnv,
  online: Known[] = [],
  version?: string,
) => {
  const fake = controller(known, online, version)
  const lines: string[] = []
  const ok = await run({
    session: fake.session,
    nodes,
    env,
    out: (line) => lines.push(line),
  })
  return { ok, lines, writes: fake.writes }
}

describe("node-address run", () => {
  test("reports what it would reserve and writes nothing without UNIFI_NODE_ADDRESS=apply", async () => {
    const { ok, lines, writes } = await runWith(
      [{ ...pveNext }, { ...nodeB }],
      {},
    )

    expect(ok).toBe(true)
    expect(writes).toEqual([])
    expect(lines).toContain(
      "would: reserve the address of node-b for aa:bb:cc:00:00:02 on Default",
    )
    expect(lines.at(-1)).toMatch(/^HELD: nothing was written/)
  })

  test("reserves the second node's address by its name, leaves the first as it is and reads it back", async () => {
    const { ok, lines, writes } = await runWith(
      [{ ...pveNext }, { ...nodeB }],
      { UNIFI_NODE_ADDRESS: "apply" },
    )

    expect(writes).toEqual([
      {
        path: `${BASE}/rest/user/c2`,
        body: { use_fixedip: true, fixed_ip: "192.0.2.6", network_id: "lan" },
      },
    ])
    expect(lines).toContain("PASS - node-b has its address reserved")
    expect(lines).toContain("PASS - pve-next has its address reserved")
    expect(ok).toBe(true)
  })

  test("changes nothing when both addresses are already reserved", async () => {
    const { ok, writes, lines } = await runWith(
      [
        { ...pveNext },
        {
          ...nodeB,
          use_fixedip: true,
          fixed_ip: "192.0.2.6",
          network_id: "lan",
        },
      ],
      { UNIFI_NODE_ADDRESS: "apply" },
    )

    expect({ ok, writes }).toEqual({ ok: true, writes: [] })
    expect(lines).toContain("Nothing to change: both addresses are reserved.")
  })

  test.each([
    [
      "the controller has never seen the node",
      [{ ...pveNext }],
      [],
      /the controller knows a client named node-b/,
    ],
    [
      "another client holds the address",
      [
        { ...pveNext },
        { ...nodeB },
        {
          _id: "c3",
          mac: "aa:bb:cc:00:00:03",
          use_fixedip: true,
          fixed_ip: "192.0.2.6",
        },
      ],
      [],
      /the address of node-b is held or in use by no other client/,
    ],
    [
      "another machine is using the address now",
      [{ ...pveNext }, { ...nodeB }],
      [{ mac: "aa:bb:cc:00:00:09", ip: "192.0.2.6" }],
      /the address of node-b is held or in use by no other client/,
    ],
  ])(
    "refuses and writes nothing when %s",
    async (_why, known, online, failure) => {
      const { ok, writes, lines } = await runWith(
        known,
        { UNIFI_NODE_ADDRESS: "apply" },
        online,
      )

      expect(ok).toBe(false)
      expect(writes).toEqual([])
      expect(lines.find((line) => line.startsWith("FAIL"))).toMatch(failure)
    },
  )

  // Review finding reservation identity: two records for one MAC make the holder of the address ambiguous.
  test("refuses a node whose MAC has a second record with a fixed address, even when nothing needs writing", async () => {
    const { ok, writes, lines } = await runWith(
      [
        { ...pveNext },
        {
          ...nodeB,
          use_fixedip: true,
          fixed_ip: "192.0.2.6",
          network_id: "lan",
        },
        {
          _id: "c3",
          mac: "AA:BB:CC:00:00:02",
          name: "old-node-b",
          use_fixedip: true,
          fixed_ip: "192.0.2.9",
          network_id: "lan",
        },
      ],
      { UNIFI_NODE_ADDRESS: "apply" },
    )

    expect(ok).toBe(false)
    expect(writes).toEqual([])
    expect(lines.some((line) => line.startsWith("FAIL"))).toBe(true)
  })

  // HOO-612 finding reservation-readback-identity: two records that share the selected ID make the write ambiguous.
  test("refuses before any write a node whose ID is shared by a second record", async () => {
    const { ok, writes, lines } = await runWith(
      [
        { ...pveNext },
        { ...nodeB, fixed_ip: "192.0.2.77" },
        {
          _id: nodeB._id,
          mac: "AA:BB:CC:00:00:77",
          name: "unrelated",
          use_fixedip: false,
        },
      ],
      { UNIFI_NODE_ADDRESS: "apply" },
    )

    expect(ok).toBe(false)
    expect(writes).toEqual([])
    expect(lines.some((line) => line.startsWith("FAIL"))).toBe(true)
  })

  test("refuses an address outside every network of the controller", async () => {
    const fake = controller([{ ...pveNext }, { ...nodeB }])
    const lines: string[] = []
    const ok = await run({
      session: fake.session,
      nodes: [nodes[0], { hostname: "node-b", address: "203.0.113.9" }],
      env: { UNIFI_NODE_ADDRESS: "apply" },
      out: (line) => lines.push(line),
    })

    expect(ok).toBe(false)
    expect(fake.writes).toEqual([])
    expect(lines).toContain(
      "FAIL - the address of node-b is inside one of the controller's networks",
    )
  })

  // HOO-612 finding reservation-network-host-address: the node must be handed a usable host address.
  test.each([
    ["the gateway", "192.0.2.1"],
    ["the network address", "192.0.2.0"],
    ["the broadcast address", "192.0.2.255"],
  ])(
    "refuses %s for either node and writes nothing",
    async (_name, address) => {
      for (const bad of [0, 1]) {
        const fake = controller([{ ...pveNext }, { ...nodeB }])
        const lines: string[] = []
        const ok = await run({
          session: fake.session,
          nodes: nodes.map((node, index) =>
            index === bad ? { ...node, address } : node,
          ),
          env: { UNIFI_NODE_ADDRESS: "apply" },
          out: (line) => lines.push(line),
        })

        expect(ok).toBe(false)
        expect(fake.writes).toEqual([])
        expect(
          lines.some((line) =>
            line.includes(
              "is a host address of its network, not the gateway, network or broadcast address",
            ),
          ),
        ).toBe(true)
      }
    },
  )

  // HOO-612 finding reservation-canonical-address: one address spelled two ways is still one address, and a
  // zero-padded spelling is not an address the controller would hold.
  test.each([
    ["zero-padded", "192.0.2.006"],
    ["zero-padded in the second octet", "192.000.2.6"],
    ["with a fifth number", "192.0.2.6.0"],
  ])(
    "refuses a %s address for either node and writes nothing",
    async (_name, address) => {
      for (const bad of [0, 1]) {
        const fake = controller([{ ...pveNext }, { ...nodeB }])
        const lines: string[] = []
        const ok = await run({
          session: fake.session,
          nodes: nodes.map((node, index) =>
            index === bad ? { ...node, address } : node,
          ),
          env: { UNIFI_NODE_ADDRESS: "apply" },
          out: (line) => lines.push(line),
        })

        expect(ok).toBe(false)
        expect(fake.writes).toEqual([])
        expect(lines.join("\n")).toMatch(/canonical dotted IPv4 address/)
      }
    },
  )

  test("refuses two nodes at one address and writes nothing", async () => {
    const fake = controller([{ ...pveNext }, { ...nodeB }])
    const lines: string[] = []
    const ok = await run({
      session: fake.session,
      nodes: [nodes[0], { ...nodes[1], address: "192.0.2.5" }],
      env: { UNIFI_NODE_ADDRESS: "apply" },
      out: (line) => lines.push(line),
    })

    expect(ok).toBe(false)
    expect(fake.writes).toEqual([])
    expect(lines).toContain("FAIL - the nodes have two different addresses")
  })

  test("refuses to write on a Network version it was not written for", async () => {
    await expect(
      runWith(
        [{ ...pveNext }, { ...nodeB }],
        { UNIFI_NODE_ADDRESS: "apply" },
        [],
        "12.0.1",
      ),
    ).rejects.toThrow(/not one this was written for/)
  })

  // Review finding reservation-target-identity: one record named for both nodes was written twice.
  test("refuses one controller record that matches both nodes and writes nothing", async () => {
    const both = {
      _id: "c9",
      mac: "aa:bb:cc:00:00:09",
      name: "pve-next",
      hostname: "node-b",
    }
    const { ok, lines, writes } = await runWith([both], {
      UNIFI_NODE_ADDRESS: "apply",
    })

    expect(ok).toBe(false)
    expect(writes).toEqual([])
    expect(lines.join("\n")).toMatch(/two different controller clients/)
  })

  // The read-back follows the clients the writes went to, never the names again.
  test("verifies the same clients it wrote, even when a new client takes the name", async () => {
    const known: Known[] = [{ ...pveNext }, { ...nodeB }]
    const fake = controller(known)
    const put = fake.session.put.bind(fake.session)
    ;(fake.session as unknown as { put: typeof put }).put = async <T>(
      path: string,
      body: unknown,
    ) => {
      const result = await put<T>(path, body)
      known.push({ _id: "c3", mac: "aa:bb:cc:00:00:03", name: "node-b" })
      return result
    }
    const lines: string[] = []
    const ok = await run({
      session: fake.session,
      nodes,
      env: { UNIFI_NODE_ADDRESS: "apply" },
      out: (line) => lines.push(line),
    })

    expect(ok).toBe(true)
    expect(fake.writes.map((write) => write.path)).toEqual([
      `${BASE}/rest/user/c2`,
    ])
  })

  // Review finding reservation-proof: the read-back must show the same client, its MAC and the
  // address held by it alone before the DHCP reload is trusted.
  test.each([
    [
      "the record's MAC changes under the write",
      (record: Known) => {
        record.mac = "aa:bb:cc:00:00:77"
      },
    ],
    [
      "another client holds the address after the write",
      (_record: Known, known: Known[]) => {
        known.push({
          _id: "c4",
          mac: "aa:bb:cc:00:00:04",
          name: "other",
          use_fixedip: true,
          fixed_ip: "192.0.2.6",
          network_id: "lan",
        })
      },
    ],
  ])("fails the read-back when %s", async (_why, change) => {
    const known: Known[] = [{ ...pveNext }, { ...nodeB }]
    const fake = controller(known)
    const put = fake.session.put.bind(fake.session)
    ;(fake.session as unknown as { put: typeof put }).put = async <T>(
      path: string,
      body: unknown,
    ) => {
      const result = await put<T>(path, body)
      change(known.find((client) => client._id === "c2") as Known, known)
      return result
    }
    const lines: string[] = []
    const ok = await run({
      session: fake.session,
      nodes,
      env: { UNIFI_NODE_ADDRESS: "apply" },
      out: (line) => lines.push(line),
    })

    expect(ok).toBe(false)
    expect(lines.join("\n")).toMatch(/FAIL - node-b has its address reserved/)
  })
})
