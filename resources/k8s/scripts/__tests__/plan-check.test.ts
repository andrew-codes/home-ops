import type { TerraformPlan } from "@ha/terraform"
import { checkPlan, cpuTypeChanges, STORAGE_NIC, VM_ADDRESS } from "../plan-check"

const management = {
  id: 0,
  model: "virtio",
  bridge: "vmbr0",
  macaddr: "bc:24:11:f1:b9:10",
}
const storage = {
  id: STORAGE_NIC.id,
  model: "virtio",
  bridge: STORAGE_NIC.bridge,
  macaddr: STORAGE_NIC.macaddr,
}

const vm = (
  actions: string[],
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): TerraformPlan => ({
  resource_changes: [
    { address: VM_ADDRESS, change: { actions, before, after } },
  ],
})

const base = { name: "k8s-main", memory: 65536, network: [management] }

describe("checkPlan", () => {
  it("accepts a plan that only adds the storage NIC", () => {
    const verdict = checkPlan(
      vm(["update"], base, { ...base, network: [management, storage] }),
    )

    expect(verdict.ok).toBe(true)
    expect(verdict.problems).toEqual([])
    expect(verdict.summary.join("\n")).toContain("adds network 1 on vmbr1")
  })

  it("accepts a plan with nothing to do", () => {
    const verdict = checkPlan(vm(["no-op"], base, base))

    expect(verdict.ok).toBe(true)
    expect(verdict.summary).toEqual([
      "Nothing to change: the VM already has the storage NIC.",
    ])
  })

  // Intent: HOO-215, no apply reboots the VM, and an older state still plans clean.
  describe("automatic_reboot", () => {
    const olderState = { ...base, automatic_reboot: true }
    const turnedOff = { ...base, automatic_reboot: false }

    it("is nothing to change when a plan only turns it off", () => {
      const verdict = checkPlan(vm(["update"], olderState, turnedOff))

      expect(verdict).toEqual({
        ok: true,
        changesVm: false,
        summary: ["Nothing to change: the VM already has the storage NIC."],
        problems: [],
      })
    })

    it("may be turned off by the plan that adds the storage NIC", () => {
      const verdict = checkPlan(
        vm(["update"], olderState, {
          ...turnedOff,
          network: [management, storage],
        }),
      )

      expect(verdict.ok).toBe(true)
      expect(verdict.changesVm).toBe(true)
    })

    it("is refused when a plan turns it on", () => {
      const verdict = checkPlan(
        vm(["update"], turnedOff, {
          ...olderState,
          network: [management, storage],
        }),
      )

      expect(verdict.ok).toBe(false)
      expect(verdict.problems.join("\n")).toContain(
        "would also change: automatic_reboot",
      )
    })
  })

  it.each([["delete"], ["delete", "create"], ["create", "delete"]])(
    "refuses a plan that would %s the VM",
    (...actions) => {
      const verdict = checkPlan(vm(actions, base, {}))

      expect(verdict.ok).toBe(false)
      expect(verdict.problems[0]).toContain(
        "takes the VM and the cluster with it",
      )
    },
  )

  it("refuses any other attribute that would change", () => {
    const verdict = checkPlan(
      vm(["update"], base, {
        ...base,
        memory: 32768,
        network: [management, storage],
      }),
    )

    expect(verdict.ok).toBe(false)
    expect(verdict.problems.join("\n")).toContain("would also change: memory")
  })

  it("refuses a change to the first NIC", () => {
    const verdict = checkPlan(
      vm(["update"], base, {
        ...base,
        network: [{ ...management, bridge: "vmbr1" }, storage],
      }),
    )

    expect(verdict.ok).toBe(false)
    expect(verdict.problems.join("\n")).toContain("would change network 0")
  })

  it("refuses to remove a NIC", () => {
    const verdict = checkPlan(
      vm(
        ["update"],
        { ...base, network: [management, storage] },
        { ...base, network: [storage] },
      ),
    )

    expect(verdict.ok).toBe(false)
    expect(verdict.problems.join("\n")).toContain("would remove network 0")
  })

  it("refuses a storage NIC on the wrong bridge or with the wrong MAC", () => {
    const wrongBridge = checkPlan(
      vm(["update"], base, {
        ...base,
        network: [management, { ...storage, bridge: "vmbr0" }],
      }),
    )
    const wrongMac = checkPlan(
      vm(["update"], base, {
        ...base,
        network: [management, { ...storage, macaddr: "aa:aa:aa:aa:aa:aa" }],
      }),
    )

    expect(wrongBridge.ok).toBe(false)
    expect(wrongMac.ok).toBe(false)
  })

  it("refuses a plan that changes another resource", () => {
    const verdict = checkPlan({
      resource_changes: [
        ...(vm(["update"], base, { ...base, network: [management, storage] })
          .resource_changes ?? []),
        { address: "proxmox_lxc.old", change: { actions: ["delete"] } },
      ],
    })

    expect(verdict.ok).toBe(false)
    expect(verdict.problems.join("\n")).toContain(
      "proxmox_lxc.old would change (delete)",
    )
  })

  it("compares the MAC without regard to case", () => {
    const verdict = checkPlan(
      vm(["update"], base, {
        ...base,
        network: [
          management,
          { ...storage, macaddr: storage.macaddr.toUpperCase() },
        ],
      }),
    )

    expect(verdict.ok).toBe(true)
  })
})

// Intent: HOO-544, the captain's words: provision must not change k8s-main's CPU type before the
// restart mode the captain times has run.
describe("cpuTypeChanges", () => {
  const withCpu = (type: string) => ({ ...base, cpu: [{ type, sockets: 1, cores: 16 }] })

  it("reports a plan that moves the VM from host to x86-64-v3", () => {
    expect(cpuTypeChanges(vm(["update"], withCpu("host"), withCpu("x86-64-v3")))).toBe(true)
  })

  it("does not report a plan that keeps the CPU type", () => {
    expect(cpuTypeChanges(vm(["update"], withCpu("x86-64-v3"), withCpu("x86-64-v3")))).toBe(false)
  })

  it("does not report a plan that leaves the VM alone", () => {
    expect(cpuTypeChanges(vm(["no-op"], withCpu("host"), withCpu("x86-64-v3")))).toBe(false)
  })

  it("does not report a plan that creates the VM, since there is no running VM to change", () => {
    expect(cpuTypeChanges(vm(["create"], null, withCpu("x86-64-v3")))).toBe(false)
  })

  it("does not report a plan that only adds the storage NIC", () => {
    expect(
      cpuTypeChanges(vm(["update"], withCpu("host"), { ...withCpu("host"), network: [management, storage] })),
    ).toBe(false)
  })
})
