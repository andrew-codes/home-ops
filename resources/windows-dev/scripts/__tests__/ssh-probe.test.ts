import { holdPort } from "@ha/configure-jest/src/hold-port"
import { execFile } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { canLogin, waitForPort } from "../ssh-probe"

jest.mock("node:child_process", () => ({ execFile: jest.fn() }))

// The accepted key must be the selected one by fingerprint, as ssh-keygen prints it.
const keyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "probe-key-"))
const identityFile = path.join(keyDirectory, "operator-1.pub")
const keygen = (args: string[]): string =>
  jest
    .requireActual<typeof import("node:child_process")>("node:child_process")
    .execFileSync("ssh-keygen", args, { encoding: "utf8" })
keygen(["-q", "-t", "ed25519", "-N", "", "-f", identityFile.slice(0, -4)])
const fingerprint = keygen(["-lf", identityFile]).split(" ")[1]
afterAll(() => fs.rmSync(keyDirectory, { recursive: true, force: true }))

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
    await expect(
      waitForPort("127.0.0.1", await holdPort(), 300, "no ssh in time", 100),
    ).rejects.toThrow("no ssh in time")
  })
})

describe("canLogin", () => {
  const answer = (error: Error | null) =>
    (execFile as unknown as jest.Mock).mockImplementation(
      (_cmd, _args, _opts, callback) =>
        callback(
          error,
          "",
          `debug1: Server accepts key: /k ED25519 ${fingerprint} agent\nAuthenticated to dev ([10.2.0.181]:22) using "publickey".`,
        ),
    )

  // Which host key it trusts is in the options its caller gives it, so it may add none of its own.
  it("probes read-only with the operator key and never turns the host key check off", async () => {
    answer(null)
    await expect(
      canLogin(
        "10.2.0.181",
        "dev",
        `-o IdentitiesOnly=yes -o IdentityFile=${identityFile}`,
      ),
    ).resolves.toBe(true)
    const calls = (execFile as unknown as jest.Mock).mock.calls
    const [cmd, args] = calls[0]
    expect(cmd).toBe("ssh")
    expect(args).toEqual(
      expect.arrayContaining([
        `IdentityFile=${identityFile}`,
        "BatchMode=yes",
        "dev@10.2.0.181",
        "exit",
      ]),
    )
    expect(args.join(" ")).not.toMatch(
      /KnownHosts|StrictHostKeyChecking=(?!yes )/,
    )
  })

  it("says no when ssh fails", async () => {
    answer(new Error("Connection timed out"))
    await expect(
      canLogin("10.2.0.181", "dev", `-o IdentityFile=${identityFile}`),
    ).resolves.toBe(false)
  })
})
