import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { storageControl } from "../../../scripts/storage-control"
import { cleanUp, temporaryDirectory } from "../../test-support/proxmox"

// HOO-1506: "require matching, timed k8s-main storage controls around its own observation
// before it reports a pass or releases the reset service", and "fail closed".
// infrastructure/base/arc's test owns what probe.py then accepts.

const holding: Array<() => void> = []
afterAll(() => holding.forEach((release) => release()))
afterAll(cleanUp)

const listen = async () => {
  const server = net.createServer()
  holding.push(() => server.close())
  await once(server.listen(0, "127.0.0.1"), "listening")
  return server
}
const portOf = (socket: net.Server | net.Socket) =>
  (socket.address() as net.AddressInfo).port

// The playbook runs here, not over SSH; the probe it sends keeps its files in memory, as on Linux.
;(process.platform === "linux" ? needsAnsible(test) : test.skip)(
  "storage-control.yml connects from the other host and keeps its record, or fails",
  async () => {
    const nas = await listen()
    // The near end of a connection: its port refuses connections while the connection is open.
    const held = net.connect(portOf(nas), "127.0.0.1")
    holding.push(() => held.destroy())
    await once(held, "connect")
    const folder = temporaryDirectory()
    const file = (name: string) => path.join(folder, name)
    const listFor = (port: number) => {
      fs.writeFileSync(
        file("targets.json"),
        JSON.stringify({
          home_ranges: ["127.0.0.0/8"],
          router_addresses: ["127.0.0.2"],
          forwards: [],
          targets: [
            { kind: "home", address: "127.0.0.1", port },
            { kind: "router", address: "127.0.0.2", port: 443 },
          ],
          public: { address: "1.1.1.1", port: 443 },
        }),
      )
      return `127.0.0.1:${port}`
    }
    const control = (storage: string) =>
      storageControl(
        "k8s-main",
        {
          phase: "control-before",
          storage,
          inventory: file("targets.json"),
          out: file("record.json"),
        },
        { ansible_connection: "local" },
      )

    await control(listFor(portOf(nas)))

    expect(JSON.parse(fs.readFileSync(file("record.json"), "utf8"))).toEqual(
      expect.objectContaining({
        phase: "storage-before",
        // Only the storage target: the other computer cannot speak for the rest.
        targets: ["open", null],
      }),
    )

    fs.rmSync(file("record.json"))
    await expect(control(listFor(portOf(held)))).rejects.toThrow(
      "Isolation is not proven",
    )
    expect(fs.existsSync(file("record.json"))).toBe(false)
  },
  180_000,
)
