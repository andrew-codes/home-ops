import { loadPortTargets, parsePortTargets } from "../config"

const nas = { role: "nas-nic2", switchMac: "AC:8B:A9:00:00:01", port: 6 }
const pve = { role: "pve-spare", switchMac: "ac:8b:a9:00:00:01", port: 7 }
const node2 = {
  role: "pve-node-2-spare",
  switchMac: "ac:8b:a9:00:00:01",
  port: 8,
}

describe("the committed ports.json", () => {
  test("names exactly one port for each end of the storage link, pve-node-2 included", () => {
    const roles = loadPortTargets()
      .map((target) => target.role)
      .sort()
    expect(roles).toEqual(["nas-nic2", "pve-node-2-spare", "pve-spare"])
  })
})

describe("parsePortTargets", () => {
  test("an empty list names no port, so the storage phase is skipped", () => {
    expect(parsePortTargets({ ports: [] })).toEqual([])
  })

  test("accepts every end and lower-cases the MACs", () => {
    expect(parsePortTargets({ ports: [nas, pve, node2] })).toEqual([
      { role: "nas-nic2", switchMac: "ac:8b:a9:00:00:01", port: 6 },
      { role: "pve-spare", switchMac: "ac:8b:a9:00:00:01", port: 7 },
      { role: "pve-node-2-spare", switchMac: "ac:8b:a9:00:00:01", port: 8 },
    ])
  })

  test("accepts the three ends on two switches", () => {
    const other = { ...pve, switchMac: "ac:8b:a9:00:00:02", port: 6 }
    expect(parsePortTargets({ ports: [nas, other, node2] })).toHaveLength(3)
  })

  test.each([
    [{}, '"ports" array'],
    [{ ports: [{ ...nas, role: "x" }, pve, node2] }, "role must be one of"],
    [{ ports: [{ ...nas, switchMac: "nope" }, pve, node2] }, "switchMac"],
    [{ ports: [{ ...nas, port: 0 }, pve, node2] }, "port number"],
    [{ ports: [{ ...nas, port: "6" }, pve, node2] }, "port number"],
    [{ ports: [{ ...nas, expectedMacs: ["x"] }, pve, node2] }, "expectedMacs"],
    [{ ports: [nas] }, 'exactly one "pve-spare"'],
    [{ ports: [nas, pve] }, 'exactly one "pve-node-2-spare"'],
    [{ ports: [nas, pve, node2, node2] }, "exactly one"],
    [{ ports: [nas, { ...pve, port: 6 }, node2] }, "listed twice"],
  ])("rejects %j", (input, message) => {
    expect(() => parsePortTargets(input)).toThrow(message)
  })
})
