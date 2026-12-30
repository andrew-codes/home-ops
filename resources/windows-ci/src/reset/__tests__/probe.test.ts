import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { cleanUp, temporaryDirectory } from "../../test-support/proxmox"
import { hasPwsh, runOnWindows, windowsGuest } from "../../test-support/windows"

// The plan the user approved: "The probe from HOO-711 runs inside Windows as c4-runner".
// infrastructure/base/arc's test owns what the observations then prove.

const holding: Array<() => void> = []
afterAll(() => holding.forEach((release) => release()))
afterAll(cleanUp)

const listen = () =>
  new Promise<net.Server>((resolve) => {
    const server = net.createServer()
    holding.push(() => server.close())
    server.listen(0, "127.0.0.1", () => resolve(server))
  })
const portOf = (socket: net.Server | net.Socket) =>
  (socket.address() as net.AddressInfo).port

;(hasPwsh ? needsAnsible(test) : test.skip)(
  "probe.yml connects to each target as the jobs' user and keeps states, not addresses",
  async () => {
    const open = await listen()
    // The near end of a connection: its port refuses connections, and the system gives it
    // to no other program while the connection is open.
    const held = net.connect(portOf(open), "127.0.0.1")
    holding.push(() => held.destroy())
    await once(held, "connect")
    const guest = windowsGuest({ users: ["ciadmin", "c4-runner"] })
    fs.mkdirSync(guest.runnerRoot, { recursive: true })
    const observed = path.join(temporaryDirectory(), "observed.json")
    const target = (port: number) => ({ address: "127.0.0.1", port })

    const result = runOnWindows(
      path.join(__dirname, "..", "probe.yml"),
      guest,
      {
        observed_file: observed,
        probe_request: JSON.stringify({
          run: "this-run",
          inventory: "this-list",
          targets: [target(portOf(open)), target(portOf(held))],
          public: target(portOf(open)),
          github: target(portOf(open)),
        }),
      },
    )

    expect(result.output).toContain("failed=0")
    // HOO-1506, "the same observation": the run and list go back with what was seen.
    expect(JSON.parse(fs.readFileSync(observed, "utf8"))).toEqual({
      run: "this-run",
      inventory: "this-list",
      targets: ["open", "refused"],
      public: "open",
      github: "open",
    })
    // The jobs' user, with a password of its own for this start.
    expect(guest.calls()).toEqual(
      expect.arrayContaining([
        "Set-LocalUser c4-runner",
        "Register-ScheduledTask windows-ci-probe WINDOWS-CI\\c4-runner Limited",
      ]),
    )
    expect(result.output).not.toContain('127.0.0.1"')
  },
  180_000,
)
