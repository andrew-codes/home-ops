// Intent (the captain's choice in review): the CI commands send no login until
// the router's certificate fingerprint is pinned and matches, and the probe
// shows the fingerprint without one.
import type { HttpRequest, HttpsTransportOptions } from "@ha/unifi-client"
import { createHttpsTransport } from "@ha/unifi-client"

import script from "../../../scripts/ci"

jest.mock("@ha/unifi-client", () => ({
  ...jest.requireActual("@ha/unifi-client"),
  createHttpsTransport: jest.fn(),
}))

const PIN = "ab".repeat(32)

const requests: HttpRequest[] = []
const asked: string[] = []
const configurationApi = {
  get: async (name: string) => {
    asked.push(name)
    return name.startsWith("pve") || name.endsWith("ip") ? "10.9.0.1" : "secret"
  },
} as unknown as Parameters<typeof script>[0]

beforeEach(() => {
  requests.length = 0
  asked.length = 0
  delete process.env.UNIFI_TLS_FINGERPRINT
  jest
    .mocked(createHttpsTransport)
    .mockImplementation((options: HttpsTransportOptions) => async (request) => {
      options.onCertificate?.("AA:BB")
      requests.push(request)
      return { status: 401, headers: {}, body: "" }
    })
})

test.each(["plan", "apply", "verify"])(
  "ci-%s sends nothing without a pinned fingerprint",
  async (mode) => {
    await expect(script(configurationApi, undefined, { mode })).rejects.toThrow(
      "UNIFI_TLS_FINGERPRINT",
    )

    expect(requests).toEqual([])
    expect(asked).not.toContain("unifi/password")
  },
)

test("the probe shows the fingerprint without reading or sending a login", async () => {
  const printed: string[] = []
  const log = jest
    .spyOn(console, "log")
    .mockImplementation((line: string) => void printed.push(line))

  await script(configurationApi, undefined, { mode: "probe" })
  log.mockRestore()

  expect(printed.join("\n")).toContain("AA:BB")
  expect(requests.map((request) => request.path)).toEqual(["/"])
  expect(requests[0]?.body).toBeUndefined()
  expect(asked).toEqual(["unifi/ip"])
})

test("pins the login to the fingerprint it was given", async () => {
  process.env.UNIFI_TLS_FINGERPRINT = PIN

  await expect(
    script(configurationApi, undefined, { mode: "probe" }),
  ).rejects.toThrow("login failed")

  expect(jest.mocked(createHttpsTransport).mock.lastCall?.[0].fingerprint).toBe(
    PIN,
  )
})
