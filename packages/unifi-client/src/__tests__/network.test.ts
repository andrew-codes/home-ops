import {
  createNetwork,
  createPortProfile,
  deleteNetwork,
  getSysInfo,
  listClients,
  listDeviceConfigs,
  listDeviceStates,
  listNetworks,
  listPortProfiles,
  setPortOverrides,
  updateNetwork,
} from "../network"
import type { UnifiSession } from "../session"

const session = () => {
  const calls: Array<[string, string, unknown?]> = []
  const impl = {
    get: jest.fn(async (path: string) => {
      calls.push(["GET", path])
      return { data: [{ _id: "1", name: "x", version: "11.1.61" }] }
    }),
    post: jest.fn(async (path: string, body: unknown) => {
      calls.push(["POST", path, body])
      return { data: [{ _id: "new", ...(body as object) }] }
    }),
    put: jest.fn(async (path: string, body: unknown) => {
      calls.push(["PUT", path, body])
      return { data: [] }
    }),
    delete: jest.fn(async (path: string) => {
      calls.push(["DELETE", path])
      return { data: [] }
    }),
  }
  return { calls, session: impl as unknown as UnifiSession }
}

describe("network API", () => {
  test("reads from the legacy site endpoints", async () => {
    const { calls, session: s } = session()

    await getSysInfo(s)
    await listNetworks(s)
    await listPortProfiles(s)
    await listDeviceConfigs(s)
    await listDeviceStates(s)
    await listClients(s)

    expect(calls.map(([, path]) => path)).toEqual([
      "/proxy/network/api/s/default/stat/sysinfo",
      "/proxy/network/api/s/default/rest/networkconf",
      "/proxy/network/api/s/default/rest/portconf",
      "/proxy/network/api/s/default/rest/device",
      "/proxy/network/api/s/default/stat/device",
      "/proxy/network/api/s/default/stat/sta",
    ])
  })

  test("creates and returns the object the controller reports", async () => {
    const { session: s } = session()

    const network = await createNetwork(s, {
      name: "Storage",
      purpose: "vlan-only",
      vlan: 20,
    })
    const profile = await createPortProfile(s, { name: "Storage access" })

    expect(network).toMatchObject({ _id: "new", name: "Storage" })
    expect(profile).toMatchObject({ _id: "new", name: "Storage access" })
  })

  test("updates, deletes and sets port overrides by id", async () => {
    const { calls, session: s } = session()

    await updateNetwork(s, "n1", { enabled: true })
    await deleteNetwork(s, "n1")
    await setPortOverrides(s, "d1", [{ port_idx: 3, portconf_id: "p" }])

    expect(calls).toEqual([
      [
        "PUT",
        "/proxy/network/api/s/default/rest/networkconf/n1",
        { enabled: true },
      ],
      ["DELETE", "/proxy/network/api/s/default/rest/networkconf/n1"],
      [
        "PUT",
        "/proxy/network/api/s/default/rest/device/d1",
        { port_overrides: [{ port_idx: 3, portconf_id: "p" }] },
      ],
    ])
  })

  test("fails when a create returns nothing", async () => {
    const empty = {
      post: async () => ({ data: [] }),
    } as unknown as UnifiSession

    await expect(
      createNetwork(empty, { name: "x", purpose: "vlan-only" }),
    ).rejects.toThrow("created nothing")
  })
})
