import { parseRunnerPorts, parseSshSources } from "../config"
import { classify } from "../reach"

describe("parseRunnerPorts with no port chosen yet", () => {
  test("an empty list is valid and means the port phase is skipped", () => {
    expect(parseRunnerPorts({ ports: [] })).toEqual([])
  })
})

describe("parseRunnerPorts", () => {
  test("lower-cases the MAC and accepts one port", () => {
    expect(
      parseRunnerPorts({
        ports: [{ switchMac: "AC:8B:A9:00:00:01", port: 4 }],
      }),
    ).toEqual([{ switchMac: "ac:8b:a9:00:00:01", port: 4 }])
  })

  test("refuses a second port, a bad MAC and a bad port number", () => {
    const ok = { switchMac: "ac:8b:a9:00:00:01", port: 4 }
    expect(() => parseRunnerPorts({ ports: [ok, ok] })).toThrow("one port")
    expect(() =>
      parseRunnerPorts({ ports: [{ ...ok, switchMac: "x" }] }),
    ).toThrow("switchMac")
    expect(() => parseRunnerPorts({ ports: [{ ...ok, port: 0 }] })).toThrow(
      "port number",
    )
  })
})

describe("parseSshSources", () => {
  const base = { clusterIp: "10.9.0.10", firstmateIp: "10.9.0.11" }

  test("the Mac is shared, so the captain's computers are a third source", () => {
    expect(
      parseSshSources({ ...base, captainIps: "10.9.0.20, 10.9.0.21" }).map(
        (s) => s.ips,
      ),
    ).toEqual([["10.9.0.10"], ["10.9.0.11"], ["10.9.0.20", "10.9.0.21"]])
  })

  test("refuses to run with no captain address rather than leave them out silently", () => {
    expect(() => parseSshSources({ ...base, captainIps: undefined })).toThrow(
      "RUNNER_CAPTAIN_IPS is empty",
    )
  })

  test("refuses an address that is not IPv4", () => {
    expect(() => parseSshSources({ ...base, captainIps: "mac.local" })).toThrow(
      "not an IPv4 address",
    )
  })
})

describe("classify, on what macOS nc prints and exits with", () => {
  test.each([
    ["Connection to github.com port 443 [tcp/https] succeeded!", 0, "answered"],
    ["Connection to github.com port 443 [tcp/https] succeeded!", 1, "unknown"],
    [
      "nc: connect to 10.0.0.5 port 443 (tcp) failed: Connection refused",
      1,
      "refused",
    ],
    [
      "nc: connect to 10.0.0.5 port 443 (tcp) failed: No route to host",
      1,
      "refused",
    ],
    [
      "nc: connect to 10.0.0.5 port 443 (tcp) failed: Operation timed out",
      1,
      "silent",
    ],
    [
      "nc: connect to 10.0.0.5 port 443 (tcp) failed: Operation timed out",
      0,
      "unknown",
    ],
    [
      "nc: connect to 10.0.0.5 port 443 (tcp) failed: Operation timed out\nnc: connect to 10.0.0.5 port 443 (tcp) failed: Connection refused",
      1,
      "refused",
    ],
    [
      'nc: getaddrinfo for host "x" port 443: nodename nor servname provided, or not known',
      1,
      "no-dns",
    ],
    ["", 1, "unknown"],
  ])("%s (exit %s)", (output, code, outcome) => {
    expect(classify(output, code)).toBe(outcome)
  })
})
