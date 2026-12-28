import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { json } from "node:stream/consumers"
import { createNetwork, listNetworks } from "../network"
import { UnifiSession } from "../session"
import { createHttpsTransport } from "../transport"

const dir = mkdtempSync(path.join(tmpdir(), "unifi-transport-"))
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-keyout",
    path.join(dir, "key.pem"),
    "-out",
    path.join(dir, "cert.pem"),
  ],
  { stdio: "ignore" },
)
const key = readFileSync(path.join(dir, "key.pem"))
const cert = readFileSync(path.join(dir, "cert.pem"))
// Independent oracle: openssl computes the fingerprint, not the code under test.
const fingerprint = execFileSync(
  "openssl",
  [
    "x509",
    "-noout",
    "-fingerprint",
    "-sha256",
    "-in",
    path.join(dir, "cert.pem"),
  ],
  { encoding: "utf8" },
)
  .trim()
  .split("=")[1] as string

let requests = 0
const server = https.createServer({ key, cert }, (_req, res) => {
  requests += 1
  res.end("ok")
})
let port = 0

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  port = (server.address() as AddressInfo).port
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

// Closed after the test and not in it: a request that never settles never reaches the
// test's own cleanup, and an open socket keeps Jest from exiting.
const opened: Array<{ close: () => void }> = []
afterEach(() => {
  for (const each of opened.splice(0)) {
    each.close()
  }
})
const listen = async (standIn: net.Server): Promise<number> => {
  opened.push(standIn)
  standIn.on("connection", (socket) =>
    opened.push({ close: () => socket.destroy() }),
  )
  await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve))
  return (standIn.address() as AddressInfo).port
}

const get = (fingerprintPin?: string, onCertificate?: (f: string) => void) =>
  createHttpsTransport({
    host: "127.0.0.1",
    port,
    fingerprint: fingerprintPin,
    onCertificate,
  })({ method: "GET", path: "/", headers: {} })

// Intent (the review of the first storage apply, and the ruling that no login goes to an
// unrecognised router): with a pin set, a request is sent only to the certificate that
// matches it. A malformed pin never turns that check off, a request without a pin reports
// the certificate it met, and a silent router does not hang the run.
describe("createHttpsTransport with a self-signed certificate", () => {
  it("connects when the pin matches and reports the certificate", async () => {
    const seen: string[] = []
    const res = await get(fingerprint, (f) => seen.push(f))
    expect(res.body).toBe("ok")
    expect(seen).toEqual([fingerprint])
  })

  it("rejects a wrong pin without sending the request", async () => {
    const before = requests
    await expect(get("00".repeat(32))).rejects.toThrow(
      /does not match the pinned/,
    )
    expect(requests).toBe(before)
  })

  it.each([" ", "zz", "SHA256:", "00:11:22"])(
    "refuses a malformed pin %j instead of disabling pinning",
    (pin) => {
      expect(() =>
        createHttpsTransport({ host: "127.0.0.1", port, fingerprint: pin }),
      ).toThrow(/64 hex/)
    },
  )

  it("times out when the TLS handshake never completes", async () => {
    const silentPort = await listen(net.createServer(() => undefined))
    await expect(
      createHttpsTransport({
        host: "127.0.0.1",
        port: silentPort,
        timeoutMs: 100,
      })({ method: "GET", path: "/", headers: {} }),
    ).rejects.toThrow(/timed out/)
  })

  it("reports the certificate when no pin is set", async () => {
    const seen: string[] = []
    await get(undefined, (f) => seen.push(f))
    expect(seen).toEqual([fingerprint])
  })
})

// Intent (the reported hang): a request whose answer is cut off after its headers
// rejects promptly, so an apply can read back what the controller stored. Jest's
// 5 second limit is the bound: the transport's own timeout is 30 seconds.
describe("an answer cut off by a closed connection", () => {
  const transportTo = async (standIn: net.Server) =>
    createHttpsTransport({
      host: "127.0.0.1",
      port: await listen(standIn),
      fingerprint,
    })

  it("rejects a write the controller stored, and the caller's next read runs", async () => {
    const stored: object[] = []
    const controller = https.createServer({ key, cert }, async (req, res) => {
      if (req.method === "GET") {
        res.end(JSON.stringify({ meta: { rc: "ok" }, data: stored }))
        return
      }
      const network = { _id: "net-storage", ...((await json(req)) as object) }
      stored.push(network)
      const answer = JSON.stringify({ meta: { rc: "ok" }, data: [network] })
      res.writeHead(200, { "Content-Length": answer.length })
      res.write(answer.slice(0, 40), () => res.socket?.end())
    })
    const session = new UnifiSession(await transportTo(controller))

    await expect(
      createNetwork(session, { name: "Storage", purpose: "vlan-only" }),
    ).rejects.toThrow(/closed before the whole answer \(HTTP 200\)/)

    await expect(listNetworks(session)).resolves.toEqual([
      { _id: "net-storage", name: "Storage", purpose: "vlan-only" },
    ])
  })

  it.each([
    ["GET", /arrived\.$/],
    ["POST", /arrived\. A write may have taken effect all the same\.$/],
    ["PUT", /arrived\. A write may have taken effect all the same\.$/],
    ["DELETE", /arrived\. A write may have taken effect all the same\.$/],
  ])(
    "says of a cut-off %s whether a write may have taken effect",
    async (method, message) => {
      const controller = https.createServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { "Content-Length": 30 })
        res.write('{"meta":', () => res.socket?.end())
      })
      const transport = await transportTo(controller)

      await expect(
        transport({ method, path: "/", headers: {} }),
      ).rejects.toThrow(message)
    },
  )

  const body = '{"meta":{"rc":"ok"},"data":[]}'
  it.each([
    ["a length", `Content-Length: 30\r\n\r\n${body}`],
    [
      "chunks",
      `Transfer-Encoding: chunked\r\n\r\n14\r\n${body.slice(0, 20)}\r\na\r\n${body.slice(20)}\r\n0\r\n\r\n`,
    ],
  ])(
    "settles an answer sent with %s wherever it is cut off, and resolves only the whole one",
    async (_framing, rest) => {
      const answer = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n${rest}`
      const controller = https.createServer({ key, cert }, (req, res) => {
        const [, sent] = /^\/(\d+)$/.exec(req.url ?? "") ?? []
        if (sent === undefined) {
          res.writeHead(400).end("no such cut")
          return
        }
        req.socket.end(answer.slice(0, Number(sent)))
      })
      const transport = await transportTo(controller)

      const outcomes = await Promise.all(
        Array.from({ length: answer.length + 1 }, (_, sent) =>
          transport({ method: "GET", path: `/${sent}`, headers: {} }).then(
            (response) => response.body,
            () => "rejected",
          ),
        ),
      )

      expect(outcomes).toEqual([...Array(answer.length).fill("rejected"), body])
    },
  )
})
