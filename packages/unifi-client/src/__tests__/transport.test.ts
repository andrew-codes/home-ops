import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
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

const get = (fingerprintPin?: string, onCertificate?: (f: string) => void) =>
  createHttpsTransport({
    host: "127.0.0.1",
    port,
    fingerprint: fingerprintPin,
    onCertificate,
  })({ method: "GET", path: "/", headers: {} })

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
    const silent = net.createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve))
    const silentPort = (silent.address() as AddressInfo).port
    try {
      await expect(
        createHttpsTransport({
          host: "127.0.0.1",
          port: silentPort,
          timeoutMs: 100,
        })({ method: "GET", path: "/", headers: {} }),
      ).rejects.toThrow(/timed out/)
    } finally {
      silent.closeAllConnections?.()
      silent.close()
    }
  })

  it("reports the certificate when no pin is set", async () => {
    const seen: string[] = []
    await get(undefined, (f) => seen.push(f))
    expect(seen).toEqual([fingerprint])
  })
})
