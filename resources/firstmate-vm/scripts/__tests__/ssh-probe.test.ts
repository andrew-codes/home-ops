import { execFile } from "node:child_process"
import net from "node:net"
import { canLogin, waitForPort } from "../ssh-probe"

jest.mock("node:child_process", () => ({ execFile: jest.fn() }))

const listen = () =>
  new Promise<net.Server>((resolve) => {
    const server = net.createServer((socket) => socket.destroy())
    server.listen(0, "127.0.0.1", () => resolve(server))
  })

describe("waitForPort", () => {
  it("returns at once when the port accepts connections", async () => {
    const server = await listen()
    const { port } = server.address() as net.AddressInfo
    try {
      await expect(
        waitForPort("127.0.0.1", port, 5000, "never"),
      ).resolves.toBeUndefined()
    } finally {
      server.close()
    }
  })

  it("throws the given message once the time is up", async () => {
    const server = await listen()
    const { port } = server.address() as net.AddressInfo
    await new Promise((resolve) => server.close(resolve))
    await expect(
      waitForPort("127.0.0.1", port, 300, "no ssh in time", 100),
    ).rejects.toThrow("no ssh in time")
  })
})

describe("canLogin", () => {
  const answer = (error: Error | null) =>
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, callback) =>
        callback(error, "identityfile /k\nidentitiesonly yes\n"),
    )

  it("probes read-only with the operator key and trusts no host key", async () => {
    answer(null)
    await expect(
      canLogin("10.2.0.181", "dev", "-o IdentitiesOnly=yes -o IdentityFile=/k"),
    ).resolves.toBe(true)
    // The first call is the `ssh -G` look at the configured identities; the
    // second is the login probe itself.
    const calls = (execFile as unknown as jest.Mock).mock.calls
    expect(calls[0][1]).toContain("-G")
    const [cmd, args] = calls[1]
    expect(cmd).toBe("ssh")
    expect(args).toEqual(
      expect.arrayContaining([
        "IdentityFile=/k",
        "BatchMode=yes",
        "UserKnownHostsFile=/dev/null",
        "dev@10.2.0.181",
        "exit",
      ]),
    )
  })

  it("says no when ssh fails", async () => {
    answer(new Error("Connection timed out"))
    await expect(canLogin("10.2.0.181", "dev", "")).resolves.toBe(false)
  })
})
