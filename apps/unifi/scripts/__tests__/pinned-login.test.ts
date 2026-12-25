// Intent (the CI network's ruling, applied to the storage and runner commands):
// the login is sent only when UNIFI_TLS_FINGERPRINT is the fingerprint of the
// certificate the router shows. The probe shows that fingerprint without a login
// and sends the operator to the router itself for the value to trust.
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

import ci from "../ci"
import runner from "../runner"
import storage from "../storage"

const dir = mkdtempSync(path.join(tmpdir(), "unifi-pinned-login-"))
const key = path.join(dir, "key.pem")
const cert = path.join(dir, "cert.pem")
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
    "/CN=stand-in-router",
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "ignore" },
)
// Read as the README says to read it on the router.
const ROUTERS_OWN = execFileSync(
  "openssl",
  ["x509", "-noout", "-fingerprint", "-sha256", "-in", cert],
  { encoding: "utf8" },
)
  .trim()
  .split("=")[1] as string
const ONE_DIGIT_OFF =
  ROUTERS_OWN.slice(0, -1) + (ROUTERS_OWN.endsWith("0") ? "1" : "0")

// Takes the login and refuses every read, so a run that logs in ends at its first read.
const received: string[] = []
const router = https.createServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  (request, response) => {
    let body = ""
    request.on("data", (chunk) => (body += chunk))
    request.on("end", () => {
      received.push(`${request.method} ${request.url} ${body}`.trim())
      response.writeHead(request.url === "/api/auth/login" ? 200 : 401).end()
    })
  },
)
const LOGIN =
  'POST /api/auth/login {"username":"stand-in-user","password":"stand-in-password","remember":false}'

const asked: string[] = []
const values: Record<string, string> = {
  "unifi/ip": "127.0.0.1",
  "unifi/username": "stand-in-user",
  "unifi/password": "stand-in-password",
}
const configurationApi = {
  get: async (name: string) => {
    asked.push(name)
    return values[name] ?? "192.0.2.10"
  },
} as unknown as Parameters<typeof storage>[0]

const printed: string[] = []

beforeAll(async () => {
  await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve))
  process.env.UNIFI_PORT = String((router.address() as AddressInfo).port)
  process.env.RUNNER_CAPTAIN_IPS = "192.0.2.20"
})
afterAll(() => {
  router.close()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  received.length = 0
  asked.length = 0
  printed.length = 0
  delete process.env.UNIFI_TLS_FINGERPRINT
  delete process.env.UNIFI_STORAGE
  delete process.env.UNIFI_RUNNER
  jest
    .spyOn(console, "log")
    .mockImplementation((line: string) => void printed.push(line))
})

const COMMANDS = [
  { script: storage, name: "storage", variable: "UNIFI_STORAGE" },
  { script: runner, name: "runner", variable: "UNIFI_RUNNER" },
].flatMap(({ script, name, variable }) =>
  [
    { mode: "probe" },
    { mode: "plan" },
    { mode: "verify" },
    { mode: "apply" },
    { mode: "apply", action: "apply" },
    { mode: "apply", action: "remove" },
  ].map(({ mode, action }) => ({
    command: `${name} ${mode}${action ? ` with ${variable}=${action}` : ""}`,
    mode,
    go: () => {
      if (action) {
        process.env[variable] = action
      }
      return script(configurationApi, undefined, { mode })
    },
  })),
)

describe.each(COMMANDS)("$command", ({ mode, go }) => {
  test.each([
    { value: undefined, stops: "UNIFI_TLS_FINGERPRINT is not set" },
    { value: "", stops: "UNIFI_TLS_FINGERPRINT is not set" },
    { value: " ", stops: "must be 64 hex characters" },
    { value: "AA:BB", stops: "must be 64 hex characters" },
  ])("reads no password when the variable is $value", async (pin) => {
    if (pin.value !== undefined) {
      process.env.UNIFI_TLS_FINGERPRINT = pin.value
    }

    if (mode === "probe" && !pin.value) {
      await go()
      expect(received).toEqual(["GET /"])
    } else {
      await expect(go()).rejects.toThrow(pin.stops)
      expect(received).toEqual([])
    }

    expect(asked).toEqual(["unifi/ip"])
  })

  test.each([
    { of: "another certificate", value: "00".repeat(32) },
    { of: "the router, one digit off", value: ONE_DIGIT_OFF },
  ])(
    "sends nothing when the variable is the fingerprint of $of",
    async (pin) => {
      process.env.UNIFI_TLS_FINGERPRINT = pin.value

      await expect(go()).rejects.toThrow("does not match the pinned one")

      expect(received).toEqual([])
    },
  )

  test.each([
    { as: "as openssl prints it", value: ROUTERS_OWN },
    {
      as: "in lower case without colons",
      value: ROUTERS_OWN.replaceAll(":", "").toLowerCase(),
    },
  ])(
    "sends the login when the variable is the router's fingerprint $as",
    async (pin) => {
      process.env.UNIFI_TLS_FINGERPRINT = pin.value

      await expect(go()).rejects.toThrow(/UniFi GET .* failed \(HTTP 401\)/)

      expect(received[0]).toBe(LOGIN)
    },
  )
})

// src/storage/__tests__/run.test.ts checks the storage probe's line.
test.each([
  ["runner", runner],
  ["ci", ci],
])(
  "after its login, the %s probe says that the router's fingerprint matched",
  async (_name, script) => {
    process.env.UNIFI_TLS_FINGERPRINT = ROUTERS_OWN

    await expect(
      script(configurationApi, undefined, { mode: "probe" }),
    ).rejects.toThrow(/UniFi GET .* failed \(HTTP 401\)/)

    expect(printed).toEqual([
      `Certificate SHA-256 fingerprint: ${ROUTERS_OWN} (matches UNIFI_TLS_FINGERPRINT)`,
    ])
  },
)

test.each([
  ["storage", storage],
  ["runner", runner],
  ["ci", ci],
])(
  "the %s probe points to the router over SSH, not to the value it shows",
  async (_name, script) => {
    await script(configurationApi, undefined, { mode: "probe" })

    const text = printed.join("\n")
    expect(text).toContain(ROUTERS_OWN)
    expect(text).toContain("on the router over SSH")
    expect(text).toContain("compare the two")
    expect(text).toContain(
      "set UNIFI_TLS_FINGERPRINT to the value read on the router",
    )
  },
)
