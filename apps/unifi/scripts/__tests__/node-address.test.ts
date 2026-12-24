import run from "../node-address"

// Intent: HOO-529 part form-cluster. unifi:node-address-apply refuses an unusable input before it
// contacts the router. The values are made up: the real ones never enter the repository.
const PIN = "ab".repeat(32)

const configuration = (values: Record<string, string>) =>
  ({
    get: async (name: string) => values[name],
  }) as never

const complete = (): Record<string, string> => ({
  "unifi/ip": "127.0.0.1",
  "unifi/username": "admin",
  "unifi/password": "secret",
  "unifi/tls-fingerprint": PIN,
  "pve-next/host": "192.0.2.10",
  "pve-node-2/hostname": "second-node",
  "pve-node-2/host": "192.0.2.11",
})

describe("node-address script", () => {
  const saved = { ...process.env }
  beforeEach(() => {
    delete process.env.PVE_NODE
    delete process.env.UNIFI_TLS_FINGERPRINT
    delete process.env.UNIFI_PORT
  })
  afterEach(() => {
    process.env = { ...saved }
  })

  it("refuses pve-next as the second node's item", async () => {
    process.env.PVE_NODE = "pve-next"
    await expect(run(configuration(complete()))).rejects.toThrow("not pve-next")
  })

  it("names the empty 1Password field it cannot read", async () => {
    const values = complete()
    delete values["pve-node-2/host"]
    await expect(run(configuration(values))).rejects.toThrow(
      'Configuration value "pve-node-2/host" is empty or not set',
    )
  })

  it("refuses a second node that carries pve-next's name", async () => {
    const values = { ...complete(), "pve-node-2/hostname": "PVE-Next" }
    await expect(run(configuration(values))).rejects.toThrow("names pve-next")
  })

  it("refuses two nodes with one address before the router is contacted", async () => {
    const values = { ...complete(), "pve-node-2/host": "192.0.2.10" }
    await expect(run(configuration(values))).rejects.toThrow(
      "Refused before the router was contacted: the nodes have two different addresses",
    )
  })

  it("refuses a missing router pin before any login", async () => {
    const values = { ...complete(), "unifi/tls-fingerprint": "" }
    await expect(run(configuration(values))).rejects.toThrow(
      "unifi/tls-fingerprint",
    )
  })

  it("refuses an environment pin that differs from the saved one", async () => {
    process.env.UNIFI_TLS_FINGERPRINT = "cd".repeat(32)
    await expect(run(configuration(complete()))).rejects.toThrow(
      "differs from the fingerprint saved in 1Password",
    )
  })

  it("reports a controller it cannot reach as an error, not a pass", async () => {
    process.env.UNIFI_PORT = "1"
    await expect(run(configuration(complete()))).rejects.toThrow(
      /ECONNREFUSED|connect/i,
    )
  })
})
