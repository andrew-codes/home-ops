import { loadPortTargets, parsePortTargets } from "../config"

const nas = { role: "nas-nic2", switchMac: "AC:8B:A9:00:00:01", port: 6 }
const pve = { role: "pve-spare", switchMac: "ac:8b:a9:00:00:01", port: 7 }

describe("the committed ports.json", () => {
  test("names both ends of the storage link as the captain's probe read them", () => {
    expect(loadPortTargets()).toEqual([
      {
        role: "nas-nic2",
        switchMac: "78:45:58:47:1e:3f",
        port: 2,
        expectedMacs: ["a8:a1:59:c2:bd:7f"],
      },
      { role: "pve-spare", switchMac: "78:45:58:47:1e:3f", port: 4 },
    ])
  })
})

describe("parsePortTargets", () => {
  test("accepts both ends and lower-cases the MACs", () => {
    expect(parsePortTargets({ ports: [nas, pve] })).toEqual([
      { role: "nas-nic2", switchMac: "ac:8b:a9:00:00:01", port: 6 },
      { role: "pve-spare", switchMac: "ac:8b:a9:00:00:01", port: 7 },
    ])
  })

  test("accepts the two ends on two switches", () => {
    const other = { ...pve, switchMac: "ac:8b:a9:00:00:02", port: 6 }
    expect(parsePortTargets({ ports: [nas, other] })).toHaveLength(2)
  })

  test.each([
    [{}, '"ports" array'],
    [{ ports: [{ ...nas, role: "x" }, pve] }, "role must be one of"],
    [{ ports: [{ ...nas, switchMac: "nope" }, pve] }, "switchMac"],
    [{ ports: [{ ...nas, port: 0 }, pve] }, "port number"],
    [{ ports: [{ ...nas, port: "6" }, pve] }, "port number"],
    [{ ports: [{ ...nas, expectedMacs: ["x"] }, pve] }, "expectedMacs"],
    [{ ports: [nas] }, 'exactly one "pve-spare"'],
    [{ ports: [nas, pve, pve] }, "exactly one"],
    [{ ports: [nas, { ...pve, port: 6 }] }, "listed twice"],
  ])("rejects %j", (input, message) => {
    expect(() => parsePortTargets(input)).toThrow(message)
  })
})
