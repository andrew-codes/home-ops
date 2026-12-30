import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import type { UnifiSession } from "@ha/unifi-client"

import { undoPort16 } from "../apply"
import { type PortTarget, loadPortTargets } from "../config"
import { run } from "../run"
import {
  MAIN_SWITCH,
  SWITCH,
  allProfile,
  defaultNetwork,
  storageNetwork,
  storageProfile,
  switchConfig,
  switchState,
  targets,
} from "../test-support/fixtures"

const BASE = "/proxy/network/api/s/default"

// The committed switch MACs decide which fake switch each end lands on, so a
// ports.json that names the wrong switch fails in the tests instead of being rewritten.
const COMMITTED_MAIN_SWITCH = "68:d7:9a:5c:52:2f"
const committed = loadPortTargets().map((target) => ({
  ...target,
  switchMac: target.switchMac === COMMITTED_MAIN_SWITCH ? MAIN_SWITCH : SWITCH,
}))

const RECORD_DIR = mkdtempSync(join(tmpdir(), "unifi-records-"))
afterAll(() => rmSync(RECORD_DIR, { recursive: true, force: true }))
let controllers = 0

/** An in-memory controller: the endpoints the client calls, with real writes. */
const fakeController = (version = "11.1.61") => {
  /** Where the tool records what it made on this controller. */
  const madeDir = join(RECORD_DIR, `${++controllers}`, "made")
  /** The certificate this controller shows, which no other one has. */
  const fingerprint = controllers.toString(16).padStart(64, "0")
  const state = {
    networks: [{ ...defaultNetwork }] as Array<Record<string, unknown>>,
    profiles: [{ ...allProfile }] as Array<
      Record<string, unknown> & { _id?: string; name?: string }
    >,
    device: switchConfig() as Record<string, unknown>,
    ports: [
      { idx: 6, up: true, speed: 1000 },
      { idx: 7, up: true, speed: 1000 },
    ],
    /** The Main Switch, where pve-node-2's storage port (16) sits. */
    mainDevice: switchConfig([], MAIN_SWITCH) as Record<string, unknown>,
    mainPorts: [{ idx: 16, up: true, speed: 1000 }],
    /** What the Main Switch keeps of the overrides it is sent; a real controller may change them. */
    saveOverrides: (list: Array<Record<string, unknown>>) => list,
    clients: [] as Array<Record<string, unknown>>,
    writes: [] as string[],
    nextId: 1,
    /** True while the switch has not applied the config the controller saved. */
    applyPending: false,
    /** True when the Main Switch sends no apply field at all, which the real one never does: verify must fail on it. */
    mainOmitsApply: false,
  }
  const deviceState = (
    device: Record<string, unknown>,
    ports: Array<{ idx: number; up: boolean; speed: number }>,
    shape: "flex" | "main",
  ) => {
    const base = switchState(ports, device.mac as string)
    const overrides = (device.port_overrides ?? []) as Array<{
      port_idx: number
      portconf_id?: string
    }>
    // The shapes the real switches send (switch-raw-dump.json): the USW Flex Mini reports its apply state but no
    // last_config_applied_successfully and does report portconf_id per port; the Main Switch (USL48P) reports the
    // apply fields and no portconf_id on any port.
    const isFlexMini = shape === "flex"
    // While applyPending, the switch still runs its old config: its apply report says so.
    const pending = state.applyPending
    const reported = {
      ...device,
      ...base,
      model: isFlexMini ? "USMINI" : "USL48P",
      state: pending ? 5 : 1,
      port_table: (base.port_table ?? []).map((port) => {
        const profile = pending
          ? port.portconf_id
          : (overrides.find((o) => o.port_idx === port.port_idx)?.portconf_id ??
            port.portconf_id)
        return isFlexMini
          ? { ...port, portconf_id: profile }
          : { ...port, portconf_id: undefined }
      }),
    }
    if (isFlexMini) return reported
    if (state.mainOmitsApply) return reported
    return {
      ...reported,
      last_config_applied_successfully: !pending,
      last_successful_config_application_time: "2026-12-27T10:28:27",
    }
  }
  const session = {
    get: async (path: string) => {
      switch (path) {
        case `${BASE}/stat/sysinfo`:
          return { data: [{ version, build: "x" }] }
        case `${BASE}/rest/networkconf`:
          return { data: state.networks }
        case `${BASE}/rest/portconf`:
          return { data: state.profiles }
        case `${BASE}/rest/device`:
          // The real controller (Network 11.1.61) answers a read of this
          // path with HTTP 404; it only takes writes to rest/device/<id>.
          throw new Error(
            `UniFi GET ${path} failed (HTTP 404): {"meta":{"rc":"error","msg":"api.err.NotFound"},"data":[]}`,
          )
        case `${BASE}/stat/device`:
          return {
            data: [
              deviceState(state.device, state.ports, "flex"),
              deviceState(state.mainDevice, state.mainPorts, "main"),
            ],
          }
        case `${BASE}/stat/sta`:
          return { data: state.clients }
      }
      throw new Error(`GET ${path}`)
    },
    post: async (path: string, body: Record<string, unknown>) => {
      state.writes.push(`POST ${path}`)
      const created = { _id: `new-${state.nextId++}`, ...body }
      if (path === `${BASE}/rest/networkconf`) state.networks.push(created)
      else if (path === `${BASE}/rest/portconf`) state.profiles.push(created)
      else throw new Error(`POST ${path}`)
      return { data: [created] }
    },
    put: async (path: string, body: Record<string, unknown>) => {
      state.writes.push(`PUT ${path}`)
      if (path === `${BASE}/rest/device/dev-1`) {
        state.device = { ...state.device, ...body }
      } else if (path === `${BASE}/rest/device/dev-2`) {
        state.mainDevice = { ...state.mainDevice, ...body }
        const kept = state.mainDevice.port_overrides as
          Array<Record<string, unknown>> | undefined
        if (kept) state.mainDevice.port_overrides = state.saveOverrides(kept)
      } else if (path.startsWith(`${BASE}/rest/portconf/`)) {
        const id = path.split("/").pop()
        const profile = state.profiles.find((p) => p._id === id)
        Object.assign(profile ?? {}, body)
      } else if (path.startsWith(`${BASE}/rest/networkconf/`)) {
        const id = path.split("/").pop()
        Object.assign(state.networks.find((n) => n._id === id) ?? {}, body)
      } else throw new Error(`PUT ${path}`)
      return { data: [] }
    },
    delete: async (path: string) => {
      state.writes.push(`DELETE ${path}`)
      const id = path.split("/").pop()
      if (path.includes("/rest/portconf/")) {
        state.profiles = state.profiles.filter((p) => p._id !== id)
      } else if (path.includes("/rest/networkconf/")) {
        state.networks = state.networks.filter((n) => n._id !== id)
      } else throw new Error(`DELETE ${path}`)
      return { data: [] }
    },
  }
  return {
    state,
    madeDir,
    fingerprint,
    session: session as unknown as UnifiSession,
  }
}

const UNDO_DIR = mkdtempSync(join(tmpdir(), "unifi-undo-"))
const UNDO_FILE = join(UNDO_DIR, "undo.json")
afterAll(() => rmSync(UNDO_DIR, { recursive: true, force: true }))

/** A port apply needs a fresh undo file, which the port phase refuses to replace. */
const withUndoFile = (
  mode: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv =>
  mode === "apply" && env.UNIFI_STORAGE === "apply"
    ? {
        UNIFI_UNDO_FILE: (rmSync(UNDO_FILE, { force: true }), UNDO_FILE),
        ...env,
      }
    : env

const go = async (
  controller: ReturnType<typeof fakeController>,
  mode: Parameters<typeof run>[0],
  env: NodeJS.ProcessEnv,
  withPorts = true,
  portTargets: PortTarget[] = targets,
) => {
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    madeDir: controller.madeDir,
    fingerprint: () => controller.fingerprint,
    targets: withPorts ? portTargets : [],
    env: withUndoFile(mode, env),
    out: (line) => lines.push(line),
  })
  return { ok, text: lines.join("\n") }
}

describe("plan and apply", () => {
  test("plan reads only", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "plan", {})

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain('would: create network "Storage"')
    expect(text).toContain("PAUSED until the cables are in")
  })

  test("apply without UNIFI_STORAGE=apply writes nothing", async () => {
    const controller = fakeController()

    const { text } = await go(controller, "apply", {})

    expect(controller.state.writes).toEqual([])
    expect(text).toContain("HELD: nothing was written")
  })

  test("apply creates the network and profile but holds the ports until the cables are confirmed", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
    })

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([
      `POST ${BASE}/rest/networkconf`,
      `POST ${BASE}/rest/portconf`,
    ])
    expect(text).toContain("HELD: PAUSED until the cables are in")
    expect(controller.state.device.port_overrides).toEqual([])
  })

  test("the profile points at the id of the network it was created with", async () => {
    const controller = fakeController()

    await go(controller, "apply", { UNIFI_STORAGE: "apply" })

    const network = controller.state.networks.find((n) => n.name === "Storage")
    const profile = controller.state.profiles.find(
      (p) => p.name === "Storage access",
    )
    expect(network).toMatchObject({ purpose: "vlan-only", vlan: 20 })
    expect(profile).toMatchObject({
      native_networkconf_id: network?._id,
      tagged_vlan_mgmt: "block_all",
    })
  })

  test("with the cables confirmed it assigns both ports and keeps the other overrides", async () => {
    const controller = fakeController()
    controller.state.device = switchConfig([
      { port_idx: 1, portconf_id: "x", name: "uplink", poe_mode: "off" },
    ])
    const env = { UNIFI_STORAGE: "apply", STORAGE_LINKS_CABLED: "confirmed" }
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    controller.state.writes.length = 0

    const { ok } = await go(controller, "apply", env)

    const profile = controller.state.profiles.find(
      (p) => p.name === "Storage access",
    )
    expect(ok).toBe(true)
    expect(controller.state.device.port_overrides).toEqual([
      { port_idx: 1, portconf_id: "x", name: "uplink", poe_mode: "off" },
      { port_idx: 6, portconf_id: profile?._id },
      { port_idx: 7, portconf_id: profile?._id },
    ])
    expect(controller.state.writes).toEqual([`PUT ${BASE}/rest/device/dev-1`])
  })

  test("a second apply changes nothing", async () => {
    const controller = fakeController()
    const env = { UNIFI_STORAGE: "apply", STORAGE_LINKS_CABLED: "confirmed" }
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", env)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", env)

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain("Ports already assigned.")
  })

  test("refuses to touch any port when a link is down, even with the cables confirmed", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    controller.state.ports = [
      { idx: 6, up: false, speed: 0 },
      { idx: 7, up: true, speed: 1000 },
    ]
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })

    expect(ok).toBe(false)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain("FAIL - nas-nic2")
    expect(text).toContain("REFUSED: a port check failed")
  })

  test("refuses to write on a Network version it was not written for", async () => {
    const controller = fakeController("9.0.1")

    await expect(
      go(controller, "apply", { UNIFI_STORAGE: "apply" }),
    ).rejects.toThrow("not one this was written for")
    expect(controller.state.writes).toEqual([])
  })

  test("refuses when VLAN 20 belongs to another network", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "iot",
      name: "IoT",
      purpose: "corporate",
      vlan: 20,
    })

    const { ok, text } = await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
    })

    expect(ok).toBe(false)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain("REFUSED: a network check failed")
  })
})

describe("remove", () => {
  test("puts the ports back and deletes the profile and the network", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })

    const { text } = await go(controller, "apply", { UNIFI_STORAGE: "remove" })

    expect(controller.state.device.port_overrides).toEqual([])
    expect(controller.state.profiles.map((p) => p.name)).toEqual(["All"])
    expect(controller.state.networks.map((n) => n.name)).toEqual(["Default"])
    expect(text).toContain('deleted network "Storage"')
  })

  test("restores an override that carries other settings instead of dropping it", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    const profile = controller.state.profiles.find(
      (p) => p.name === "Storage access",
    )
    controller.state.device = switchConfig([
      {
        port_idx: 6,
        portconf_id: profile?._id as string,
        name: "NAS NIC 2",
        poe_mode: "off",
      },
    ])

    await go(controller, "apply", { UNIFI_STORAGE: "remove" })

    expect(controller.state.device.port_overrides).toEqual([
      {
        port_idx: 6,
        portconf_id: "prof-all",
        name: "NAS NIC 2",
        poe_mode: "off",
      },
    ])
  })

  test("says so when nothing is there", async () => {
    const controller = fakeController()

    const { text } = await go(controller, "apply", { UNIFI_STORAGE: "remove" })

    expect(text).toBe("Nothing to remove.")
  })
})

// Intent (HOO-1472): remove deletes the network and the port profile only when the
// tool made them. One with no record of that is refused, never guessed.
describe("remove, and who made the network and the profile", () => {
  const ORIGINS = ["absent", "made by the tool", "made by hand"] as const
  const CASES = ORIGINS.flatMap((network) =>
    ORIGINS.map((profile) => ({ network, profile })),
  )

  test.each(CASES)(
    "network $network, profile $profile",
    async ({ network, profile }) => {
      const controller = fakeController()
      await go(controller, "apply", { UNIFI_STORAGE: "apply" })
      // A hand-made object has the tool's name and settings, and its own id.
      const place = <T extends { name?: unknown; _id?: unknown }>(
        list: T[],
        name: string,
        origin: (typeof ORIGINS)[number],
      ): T[] =>
        list.flatMap((entry) => {
          if (entry.name !== name) return [entry]
          if (origin === "absent") return []
          return [
            origin === "made by hand"
              ? { ...entry, _id: `hand-${name}` }
              : entry,
          ]
        })
      controller.state.networks = place(
        controller.state.networks,
        "Storage",
        network,
      )
      controller.state.profiles = place(
        controller.state.profiles,
        "Storage access",
        profile,
      )
      const onPort = controller.state.profiles.find(
        (p) => p.name === "Storage access",
      )
      controller.state.device = switchConfig(
        onPort ? [{ port_idx: 6, portconf_id: onPort._id as string }] : [],
      )
      const before = structuredClone({
        networks: controller.state.networks,
        profiles: controller.state.profiles,
        device: controller.state.device,
      })
      controller.state.writes.length = 0

      const { ok, text } = await go(controller, "apply", {
        UNIFI_STORAGE: "remove",
      })

      const refused = [network, profile].includes("made by hand")
      expect(ok).toBe(!refused)
      if (refused) {
        expect(controller.state.writes).toEqual([])
        expect(before).toEqual({
          networks: controller.state.networks,
          profiles: controller.state.profiles,
          device: controller.state.device,
        })
        expect(text).toContain("REFUSED")
        expect(text).toContain("does not record that this tool made")
      } else {
        expect(controller.state.networks.map((n) => n.name)).toEqual([
          "Default",
        ])
        expect(controller.state.profiles.map((p) => p.name)).toEqual(["All"])
      }
    },
  )

  test("refuses a setup made before the record existed, which a later apply does not adopt", async () => {
    const controller = fakeController()
    controller.state.networks.push({ ...storageNetwork })
    controller.state.profiles.push({ ...storageProfile })
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })

    const { ok, text } = await go(controller, "apply", {
      UNIFI_STORAGE: "remove",
    })

    expect(ok).toBe(false)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain('network "Storage"')
    expect(text).toContain('port profile "Storage access"')
  })
})

// Intent (HOO-1472): the record is the only proof, so a missing id matches
// nothing, a record that cannot be kept stops the apply before it creates, and
// one controller's apply does not take another's proof away.
describe("the record of what the tool made", () => {
  test.each(["networks", "profiles"] as const)(
    "refuses an object the controller returns with no id, among the %s",
    async (kind) => {
      const controller = fakeController()
      const { _id, ...nameless } =
        kind === "networks" ? storageNetwork : storageProfile
      controller.state[kind].push(nameless)

      const { ok } = await go(controller, "apply", { UNIFI_STORAGE: "remove" })

      expect(ok).toBe(false)
      expect(controller.state.writes).toEqual([])
    },
  )

  test("creates nothing when the record cannot be saved", async () => {
    const controller = fakeController()
    // A file where the record's folder should be.
    writeFileSync(dirname(controller.madeDir), "")

    await expect(
      go(controller, "apply", { UNIFI_STORAGE: "apply" }),
    ).rejects.toThrow()

    expect(controller.state.writes).toEqual([])
  })

  test("says what it left behind when the save fails after a create", async () => {
    const controller = fakeController()
    const post = controller.session.post.bind(controller.session)
    controller.session.post = (async (
      path: string,
      body: Record<string, unknown>,
    ) => {
      const created = await post(path, body)
      // The record's folder turns into a file while the controller is answering.
      rmSync(controller.madeDir, { recursive: true })
      writeFileSync(controller.madeDir, "")
      return created
    }) as UnifiSession["post"]

    await expect(
      go(controller, "apply", { UNIFI_STORAGE: "apply" }),
    ).rejects.toThrow(
      'Created network "Storage" (id new-1) but could not record it',
    )

    expect(controller.state.writes).toEqual([`POST ${BASE}/rest/networkconf`])
  })

  // Source: the same intent. A reply with no usable id must not be saved, or
  // touch what an earlier apply to this controller recorded.
  test.each(
    (["network", "profile"] as const).flatMap((kind) =>
      [undefined, "", "../profiles/x"].map((id) => ({ kind, id })),
    ),
  )(
    "keeps earlier proof when the $kind create is answered with the id $id",
    async ({ kind, id }) => {
      const controller = fakeController()
      await go(controller, "apply", { UNIFI_STORAGE: "apply" })
      const made = structuredClone({
        networks: controller.state.networks,
        profiles: controller.state.profiles,
      })
      // Taken off the controller by hand, so that apply creates it again.
      controller.state.profiles = [{ ...allProfile }]
      if (kind === "network")
        controller.state.networks = [{ ...defaultNetwork }]
      const post = controller.session.post.bind(controller.session)
      controller.session.post = (async (
        path: string,
        body: Record<string, unknown>,
      ) => {
        const reply = (await post(path, body)) as { data: object[] }
        const hit = path.endsWith(
          kind === "network" ? "/networkconf" : "/portconf",
        )
        return hit ? { data: [{ ...reply.data[0], _id: id }] } : reply
      }) as UnifiSession["post"]

      await expect(
        go(controller, "apply", { UNIFI_STORAGE: "apply" }),
      ).rejects.toThrow(
        kind === "network"
          ? 'Created network "Storage"'
          : 'Created port profile "Storage access"',
      )
      Object.assign(controller.state, made)
      const { ok } = await go(controller, "apply", { UNIFI_STORAGE: "remove" })

      expect(ok).toBe(true)
      expect(controller.state.networks.map((n) => n.name)).toEqual(["Default"])
    },
  )

  // Source: the ruling that each record stays with the controller that created
  // the objects. A copied controller database keeps every id.
  test("refuses a controller that holds a copy of another's objects", async () => {
    const original = fakeController()
    const copy = fakeController()
    copy.madeDir = original.madeDir
    await go(original, "apply", { UNIFI_STORAGE: "apply" })
    copy.state.networks = structuredClone(original.state.networks)
    copy.state.profiles = structuredClone(original.state.profiles)

    const { ok } = await go(copy, "apply", { UNIFI_STORAGE: "remove" })

    expect(ok).toBe(false)
    expect(copy.state.writes).toEqual([])
  })

  test("still removes the first controller's setup after an apply on a second", async () => {
    const first = fakeController()
    const second = fakeController()
    second.state.nextId = 100
    second.madeDir = first.madeDir
    await go(first, "apply", { UNIFI_STORAGE: "apply" })
    await go(second, "apply", { UNIFI_STORAGE: "apply" })

    const { ok } = await go(first, "apply", { UNIFI_STORAGE: "remove" })

    expect(ok).toBe(true)
    expect(first.state.networks.map((n) => n.name)).toEqual(["Default"])
  })
})

describe("verify", () => {
  test("passes after a full apply and reports the link speed", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })

    const { ok, text } = await go(controller, "verify", {})

    expect(ok).toBe(true)
    expect(text).not.toContain("FAIL")
    expect(text).toContain("link speed 1000 Mbit/s")
  })

  test("fails while the switch has not applied the saved profile, even though the controller shows it", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })
    controller.state.applyPending = true

    const { ok, text } = await go(controller, "verify", {})

    expect(ok).toBe(false)
    expect(text).toContain("the switch reports its last configuration applied")
  })

  test("fails when the listed switch is not adopted", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })
    controller.state.device = { ...controller.state.device, adopted: false }

    const { ok, text } = await go(controller, "verify", {})

    expect(ok).toBe(false)
    expect(text).toContain("FAIL")
    expect(text).toContain("the port exists on an adopted switch")
  })

  test("fails on a controller that was never set up", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "verify", {}, false)

    expect(ok).toBe(false)
    expect(text).toContain('FAIL - network "Storage" exists')
  })
})

// Intent of the certificate line: it names the certificate the login was checked
// against, and never tells the operator to trust the value the probe saw.
describe("probe", () => {
  test("lists switches, ports and the free ones, and prints the router's certificate", async () => {
    const controller = fakeController()
    const lines: string[] = []

    const ok = await run("probe", {
      session: controller.session,
      madeDir: controller.madeDir,
      targets: [],
      env: { UNIFI_PROBE_SWITCH_MAC: SWITCH.toUpperCase() },
      out: (line) => lines.push(line),
      fingerprint: () => "AA:BB",
    })

    expect(ok).toBe(true)
    const text = lines.join("\n")
    expect(text).toContain("Network application 11.1.61")
    expect(text).toContain("AA:BB")
    expect(text).toContain(`mac ${SWITCH}`)
    expect(text).toContain("port 6")
    expect(controller.state.writes).toEqual([])
  })

  test("prints that the router's certificate matched even when a later read fails", async () => {
    const controller = fakeController()
    const failing = {
      ...controller.session,
      get: async (path: string) => {
        if (path === `${BASE}/stat/sta`) {
          throw new Error("UniFi GET failed (HTTP 500)")
        }
        return controller.session.get(path)
      },
    } as unknown as UnifiSession
    const lines: string[] = []

    await expect(
      run("probe", {
        session: failing,
        madeDir: controller.madeDir,
        targets: [],
        env: {},
        out: (line) => lines.push(line),
        fingerprint: () => "AA:BB",
      }),
    ).rejects.toThrow("HTTP 500")

    expect(lines).toEqual([
      "Certificate SHA-256 fingerprint: AA:BB (matches UNIFI_TLS_FINGERPRINT)",
    ])
  })
})

const NAS_NIC2_MAC = "a8:a1:59:c2:bd:7f"
const NODE_STORAGE_MAC = "02:00:00:20:00:02"

describe("verify, the network-wide host check", () => {
  test("does not run when one listed port names no hosts, so the node's own address does not fail", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })
    controller.state.clients = [
      { mac: NAS_NIC2_MAC, network: "Storage", sw_mac: SWITCH, sw_port: 6 },
      { mac: NODE_STORAGE_MAC, network: "Storage", sw_mac: SWITCH, sw_port: 7 },
    ]
    const listedNasOnly: PortTarget[] = [
      {
        role: "nas-nic2",
        switchMac: SWITCH,
        port: 6,
        expectedMacs: [NAS_NIC2_MAC],
      },
      { role: "pve-spare", switchMac: SWITCH, port: 7 },
    ]

    const { ok, text } = await go(controller, "verify", {}, true, listedNasOnly)

    expect(text).not.toContain("only the expected hosts")
    expect(ok).toBe(true)
  })

  test("runs when every listed port names its hosts, and fails on a host nobody listed", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })
    controller.state.clients = [
      { mac: NAS_NIC2_MAC, network: "Storage", sw_mac: SWITCH, sw_port: 6 },
      { mac: NODE_STORAGE_MAC, network: "Storage", sw_mac: SWITCH, sw_port: 7 },
      {
        mac: "00:11:22:33:44:55",
        network: "Storage",
        sw_mac: SWITCH,
        sw_port: 7,
      },
    ]
    const listedBoth: PortTarget[] = [
      {
        role: "nas-nic2",
        switchMac: SWITCH,
        port: 6,
        expectedMacs: [NAS_NIC2_MAC],
      },
      {
        role: "pve-spare",
        switchMac: SWITCH,
        port: 7,
        expectedMacs: [NODE_STORAGE_MAC],
      },
    ]

    const { ok, text } = await go(controller, "verify", {}, true, listedBoth)

    expect(text).toContain('FAIL - only the expected hosts are on "Storage"')
    expect(ok).toBe(false)
  })
})

describe("remove on a controller without an All profile", () => {
  test("deletes the profile and the network, and clears the profile from the port", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    await go(controller, "apply", {
      UNIFI_STORAGE: "apply",
      STORAGE_LINKS_CABLED: "confirmed",
    })
    controller.state.profiles = controller.state.profiles.filter(
      (p) => p.name !== "All",
    )

    const { text } = await go(controller, "apply", { UNIFI_STORAGE: "remove" })

    expect(controller.state.device.port_overrides).toEqual([])
    expect(controller.state.profiles).toEqual([])
    expect(text).toContain('deleted network "Storage"')
  })

  test("keeps the other settings of an override when only the profile is cleared", async () => {
    const controller = fakeController()
    await go(controller, "apply", { UNIFI_STORAGE: "apply" })
    const profile = controller.state.profiles.find(
      (p) => p.name === "Storage access",
    )
    controller.state.profiles = controller.state.profiles.filter(
      (p) => p.name !== "All",
    )
    controller.state.device = switchConfig([
      {
        port_idx: 6,
        portconf_id: profile?._id as string,
        name: "NAS NIC 2",
        poe_mode: "off",
      },
    ])

    await go(controller, "apply", { UNIFI_STORAGE: "remove" })

    expect(controller.state.device.port_overrides).toEqual([
      { port_idx: 6, name: "NAS NIC 2", poe_mode: "off" },
    ])
  })
})

/**
 * The committed ports.json names the NAS (port 2) and pve-next (port 4) on
 * the USW Flex Mini, and pve-node-2 (port 16) on the Main Switch. Ports 2 and 4
 * carry the cluster's live storage, so the apply must send them back exactly
 * as they were.
 */
describe("the pve-node-2 spare port beside the NAS and pve-next ports", () => {
  test("a plan changes only port 16", async () => {
    const { controller } = await liveSetup()

    const { ok, text } = await go(
      controller,
      "plan",
      { STORAGE_LINKS_CABLED: "confirmed" },
      true,
      committed,
    )

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    const steps = text.split("\n").filter((line) => line.includes("would:"))
    expect(steps).toEqual([
      `  would: pve-node-2-spare (${MAIN_SWITCH} port 16): assign profile "Storage access" (was "All")`,
    ])
  })

  test("the apply assigns port 16 and sends the Flex Mini ports back unchanged", async () => {
    const { controller, storage } = await liveSetup()
    const before = structuredClone(controller.state.device.port_overrides)

    const { ok, text } = await go(
      controller,
      "apply",
      {
        UNIFI_STORAGE: "apply",
        STORAGE_LINKS_CABLED: "confirmed",
      },
      true,
      committed,
    )

    expect(ok).toBe(true)
    expect(text).toContain(
      `done: pve-node-2-spare (${MAIN_SWITCH} port 16) now has profile "Storage access"`,
    )
    expect(controller.state.device.port_overrides).toEqual(before)
    expect(controller.state.mainDevice.port_overrides).toEqual([
      { port_idx: 16, portconf_id: storage?._id },
    ])
    expect(controller.state.writes).toEqual([`PUT ${BASE}/rest/device/dev-2`])
  })

  test("the verify fails when the Main Switch sends no apply field: only the Flex Mini may omit it", async () => {
    const { controller } = await liveSetup()
    await go(
      controller,
      "apply",
      { UNIFI_STORAGE: "apply", STORAGE_LINKS_CABLED: "confirmed" },
      true,
      committed,
    )
    controller.state.mainOmitsApply = true

    const { ok, text } = await go(controller, "verify", {}, true, committed)

    expect(ok).toBe(false)
    expect(text).toContain(
      `FAIL - pve-node-2-spare (${MAIN_SWITCH} port 16): the switch reports its last configuration applied`,
    )
  })

  test("the verify passes for all three ends after the apply", async () => {
    const { controller } = await liveSetup()
    await go(
      controller,
      "apply",
      {
        UNIFI_STORAGE: "apply",
        STORAGE_LINKS_CABLED: "confirmed",
      },
      true,
      committed,
    )

    // The NAS port names the host it must see; the stand-in controller shows it there.
    const nasMac = committed.find((t) => t.role === "nas-nic2")
      ?.expectedMacs?.[0]
    controller.state.clients = [{ mac: nasMac, sw_mac: SWITCH, sw_port: 2 }]

    const { ok, text } = await go(controller, "verify", {}, true, committed)

    expect(text).toContain(
      `PASS - pve-node-2-spare (${MAIN_SWITCH} port 16): has profile "Storage access"`,
    )
    expect(text).toContain(
      `PASS - pve-node-2-spare (${MAIN_SWITCH} port 16): link is up`,
    )
    expect(text).not.toContain("FAIL")
    expect(ok).toBe(true)
  })

  test("a link down on port 16 refuses the whole port phase and changes no port", async () => {
    const { controller } = await liveSetup()
    const before = structuredClone(controller.state.device.port_overrides)
    controller.state.mainPorts = controller.state.mainPorts.map((port) =>
      port.idx === 16 ? { ...port, up: false, speed: 0 } : port,
    )

    const { ok, text } = await go(
      controller,
      "apply",
      {
        UNIFI_STORAGE: "apply",
        STORAGE_LINKS_CABLED: "confirmed",
      },
      true,
      committed,
    )

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - pve-node-2-spare")
    expect(text).toContain("REFUSED: a port check failed")
    expect(controller.state.writes).toEqual([])
    expect(controller.state.device.port_overrides).toEqual(before)
    expect(controller.state.mainDevice.port_overrides).toEqual([])
  })
})

const liveSetup = async () => {
  const controller = fakeController()
  await go(controller, "apply", { UNIFI_STORAGE: "apply" }, true, committed)
  const storage = controller.state.profiles.find(
    (p) => p.name === "Storage access",
  )
  controller.state.device = switchConfig([
    {
      port_idx: 1,
      portconf_id: "prof-uplink",
      name: "uplink",
      poe_mode: "off",
    },
    { port_idx: 2, portconf_id: storage?._id },
    { port_idx: 4, portconf_id: storage?._id },
  ])
  controller.state.ports = [1, 2, 4].map((idx) => ({
    idx,
    up: true,
    speed: 1000,
  }))
  controller.state.writes.length = 0
  return { controller, storage }
}

/**
 * Intent: the captain's ask that the live port step can be put back by one write that
 * takes only pve-node-2's override off the Main Switch, and that a later change on
 * another port is kept. Stand-in: the in-memory controller, which keeps what it is sent.
 */
describe("the undo of the port step", () => {
  const CABLED = { UNIFI_STORAGE: "apply", STORAGE_LINKS_CABLED: "confirmed" }
  const EXISTING = [{ port_idx: 1, portconf_id: "existing-profile" }]
  const UNDO = { UNIFI_STORAGE: "undo-port16" }

  const applyPortStep = async () => {
    const { controller } = await liveSetup()
    controller.state.mainDevice.port_overrides = [...EXISTING]
    const applied = await go(controller, "apply", CABLED, true, committed)
    expect(applied.ok).toBe(true)
    return controller
  }

  test("the undo removes only port 16's override and keeps another port's later change", async () => {
    const controller = await applyPortStep()
    expect(controller.state.mainDevice.port_overrides).toContainEqual(
      expect.objectContaining({ port_idx: 16 }),
    )
    const later = { port_idx: 9, portconf_id: "later-profile" }
    controller.state.mainDevice.port_overrides = [
      ...(controller.state.mainDevice.port_overrides as object[]),
      later,
    ]

    const { ok, text } = await go(controller, "apply", UNDO, true, committed)
    expect(ok).toBe(true)
    expect(text).toContain("has no override now")
    expect(controller.state.mainDevice.port_overrides).toEqual([
      ...EXISTING,
      later,
    ])
  })

  test("the undo never writes the Flex Mini switch", async () => {
    const controller = await applyPortStep()
    const flexBefore = JSON.stringify(
      controller.state.device.port_overrides ?? null,
    )

    await go(controller, "apply", UNDO, true, committed)
    expect(JSON.stringify(controller.state.device.port_overrides ?? null)).toBe(
      flexBefore,
    )
  })

  test("the undo reads back a switch that adds fields to its overrides on save", async () => {
    const controller = await applyPortStep()
    controller.state.saveOverrides = (list) =>
      list.map((entry) => ({ ...entry, poe_mode: "auto" }))

    const { ok } = await go(controller, "apply", UNDO, true, committed)
    expect(ok).toBe(true)
    expect(controller.state.mainDevice.port_overrides).toEqual([
      { ...EXISTING[0], poe_mode: "auto" },
    ])
  })

  test("the undo reports a switch that drops another entry on save, and does not retry", async () => {
    const controller = await applyPortStep()
    controller.state.saveOverrides = (list) =>
      list.filter((entry) => entry.port_idx !== 1)

    await expect(
      go(controller, "apply", UNDO, true, committed),
    ).rejects.toThrow("did not read back the list that was sent")
    expect(
      controller.state.writes.filter((write) => write.startsWith("PUT")).length,
    ).toBe(2)
  })

  test("the undo says so and writes nothing when port 16 has no override", async () => {
    const { controller } = await liveSetup()
    controller.state.mainDevice.port_overrides = [...EXISTING]
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", UNDO, true, committed)
    expect(ok).toBe(true)
    expect(text).toContain("nothing to undo: port 16 has no override")
    expect(controller.state.writes).toEqual([])
  })

  test("the undo reports a switch that still has port 16 after the write, and does not retry", async () => {
    const controller = await applyPortStep()
    controller.state.saveOverrides = (list) => [
      ...list,
      { port_idx: 16, portconf_id: "stuck" },
    ]

    await expect(
      go(controller, "apply", UNDO, true, committed),
    ).rejects.toThrow("did not read back the list that was sent")
    expect(
      controller.state.writes.filter((write) => write.startsWith("PUT")).length,
    ).toBe(2)
  })

  test("the undo refuses when no pve-node-2 spare port is configured", async () => {
    const { controller } = await liveSetup()
    controller.state.writes.length = 0
    await expect(undoPort16(controller.session, [])).rejects.toThrow(
      "No pve-node-2-spare port is configured",
    )
    expect(controller.state.writes).toEqual([])
  })

  test("the undo refuses when the spare port's switch is not on the controller", async () => {
    const { controller } = await liveSetup()
    const elsewhere = committed.map((target) =>
      target.role === "pve-node-2-spare"
        ? { ...target, switchMac: "00:00:00:00:00:99" }
        : target,
    )
    controller.state.writes.length = 0
    await expect(undoPort16(controller.session, elsewhere)).rejects.toThrow(
      "is not on the controller",
    )
    expect(controller.state.writes).toEqual([])
  })

  test("a port step refuses to replace an undo record that already exists and changes no switch", async () => {
    const { controller } = await liveSetup()
    writeFileSync(UNDO_FILE, "[]\n")
    controller.state.writes.length = 0

    await expect(
      run("apply", {
        session: controller.session,
        madeDir: controller.madeDir,
        fingerprint: () => controller.fingerprint,
        targets: committed,
        env: { ...CABLED, UNIFI_UNDO_FILE: UNDO_FILE },
        out: () => undefined,
      }),
    ).rejects.toThrow("already exists; move it aside first")
    expect(controller.state.writes).toEqual([])
    expect(controller.state.mainDevice.port_overrides).toEqual([])
    expect(readFileSync(UNDO_FILE, "utf8")).toBe("[]\n")
  })

  test("a port step refuses to run without an undo file and changes no switch", async () => {
    const { controller } = await liveSetup()
    const { ok, text } = await go(
      controller,
      "apply",
      { ...CABLED, UNIFI_UNDO_FILE: undefined },
      true,
      committed,
    )
    expect(ok).toBe(false)
    expect(text).toContain("a port step needs UNIFI_UNDO_FILE")
    expect(controller.state.mainDevice.port_overrides).toEqual([])
  })
})
