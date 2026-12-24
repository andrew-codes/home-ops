import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { withSshPublicKeyIdentities } from "@ha/ssh-public-keys"
import { listKnownClients, withUnifiSession } from "@ha/unifi-client"

import cluster from "../cluster"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  withSshPublicKeyIdentities: jest.fn(),
}))
jest.mock("@ha/unifi-client", () => ({
  createHttpsTransport: jest.fn(() => ({})),
  withUnifiSession: jest.fn(),
  listKnownClients: jest.fn(),
}))

// Intent: HOO-529 part form-cluster. pve:cluster-check and pve:cluster-join read both nodes from
// 1Password (pve-next and pve-node-2), keep the root password off the command line, read the router's
// reservations and hand the play the cluster name (home) and the third vote the captain chose.
// The values are made up: the real ones never enter the repository.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto laptop"
const NEXT_PASSWORD = "next root password {{ 7*7 }}"

const values: Record<string, string> = {
  "pve-next/host": "192.0.2.5",
  "pve-next/password": NEXT_PASSWORD,
  "pve-node-2/hostname": "node-b\n",
  "pve-node-2/host": "192.0.2.6",
  "pve-node-2/password": "node two root password",
  "pve-next/ssh-host-key":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFirstStandInHostKey pve-next",
  "pve-node-2/ssh-host-key":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISecondStandInHostKey",
  "pbs/ssh-host-key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsStandInHostKey",
  "proxmox-ssh-key/public": `${KEY}\n`,
  "pbs/ip": "192.0.2.21",
  "pbs/username": "root",
  "pbs/password": "pbs login password",
  "unifi/ip": "192.0.2.1",
  "unifi/username": "captain",
  "unifi/password": "unifi password",
}

const configuration = (
  overrides: Record<string, string> = {},
): ConfigurationApi<Configuration> => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      if (!(name in all)) throw new Error(`no value for ${name}`)
      return all[name]
    }),
    getNames: () => [...Object.keys(all)],
    set: jest.fn(),
  } as unknown as ConfigurationApi<Configuration>
}

const run = jest.mocked(runPlaybook)
const originalEnv = process.env
let keyLogsIn = true

beforeEach(() => {
  jest.clearAllMocks()
  keyLogsIn = true
  jest.mocked(withSshPublicKeyIdentities).mockImplementation((async (
    _keys,
    _methods,
    use,
    isolation,
  ) =>
    use(async () => ({
      ansibleVars: {
        ansible_ssh_common_args: `-o ControlPath=/cp/${isolation.destination}`,
      },
      found: keyLogsIn,
    }))) as never)
  jest
    .mocked(withUnifiSession)
    .mockImplementation((async (_transport, _credentials, use) =>
      use({})) as never)
  jest.mocked(listKnownClients).mockResolvedValue([
    {
      _id: "a",
      mac: "aa:bb:cc:00:00:01",
      use_fixedip: true,
      fixed_ip: "192.0.2.5",
    },
    { _id: "b", mac: "aa:bb:cc:00:00:07", use_fixedip: false },
    {
      _id: "c",
      mac: "aa:bb:cc:00:00:09",
      use_fixedip: true,
      fixed_ip: "192.0.2.99",
    },
  ])
  process.env = { ...originalEnv, UNIFI_TLS_FINGERPRINT: "AA:BB" }
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("PVE_")) delete process.env[name]
  }
})
afterAll(() => {
  process.env = originalEnv
})

describe("cluster", () => {
  // HOO-612 choice "Pin three verified keys": each login is pinned to its machine's key, and a
  // blank key stops the run before any login.
  it("pins each node's login to its own verified host key and gives the play the PBS key", async () => {
    await cluster(configuration(), undefined, { mode: "join" })

    const pinned = jest
      .mocked(withSshPublicKeyIdentities)
      .mock.calls.map(([, , , isolation]) => [
        isolation.destination,
        isolation.hostKey,
      ])
    expect(pinned).toEqual([
      [
        "root@192.0.2.5",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFirstStandInHostKey",
      ],
      [
        "root@192.0.2.6",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISecondStandInHostKey",
      ],
    ])
    const vars = run.mock.calls.find(([name]) =>
      String(name).endsWith("cluster.yml"),
    )?.[2]
    expect(vars?.cluster_pbs_host_key).toBe(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsStandInHostKey",
    )
  })

  it.each([
    "pve-next/ssh-host-key",
    "pve-node-2/ssh-host-key",
    "pbs/ssh-host-key",
  ])("refuses a blank %s before any login", async (name) => {
    await expect(
      cluster(configuration({ [name]: " \n" }), undefined, { mode: "check" }),
    ).rejects.toThrow(
      "host key in 1Password is empty or not one public key line",
    )
    expect(withSshPublicKeyIdentities).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it("plays cluster.yml on pve-next and the new node with the mode, the name home and the PBS vote", async () => {
    await cluster(configuration(), undefined, { mode: "join" })

    const [playbook, hosts, vars] = run.mock.calls[0]
    expect(playbook).toMatch(/src\/deploy\/cluster\.yml$/)
    expect(hosts).toEqual(["192.0.2.5", "192.0.2.6"])
    expect(vars).toMatchObject({
      cluster_mode: "join",
      cluster_name: "home",
      cluster_first_host: "192.0.2.5",
      cluster_new_host: "192.0.2.6",
      cluster_third_vote: "qdevice",
      cluster_qdevice_host: "192.0.2.21",
      cluster_restrict_local_lvm: false,
      cluster_resume: false,
    })
  })

  // Review finding ssh-isolation: both inventory hosts shared pve-next's control connection.
  it("gives each node its own ssh connection, chosen per host by the play", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    const vars = run.mock.calls[0][2]
    expect(vars.cluster_ssh).toEqual({
      "192.0.2.5": {
        ansible_ssh_common_args: "-o ControlPath=/cp/root@192.0.2.5",
      },
      "192.0.2.6": {
        ansible_ssh_common_args: "-o ControlPath=/cp/root@192.0.2.6",
      },
    })
    // Ansible keeps the delegating host's inventory_hostname for a delegated task, so no
    // connection variable may be templated from it: the play sets them per host itself.
    expect(JSON.stringify(vars)).not.toContain("inventory_hostname")
    expect(vars.ansible_ssh_common_args).toBeUndefined()
  })

  // Review finding key cleanup: the grant is taken away on the PBS VM itself, with its own login and
  // its pinned host key, so a run that cannot reach a node still takes it away.
  it("takes the setup grant away from the PBS VM after a join, also when the join fails", async () => {
    await cluster(configuration(), undefined, { mode: "join" })
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster.yml",
      "cluster-revoke.yml",
    ])
    const [, hosts, vars, , secrets] = run.mock.calls[1]
    expect(hosts).toEqual(["192.0.2.21"])
    expect(vars).toMatchObject({
      ansible_user: "root",
      ansible_host_key_checking: "true",
    })
    expect(String(vars.ansible_ssh_common_args)).toMatch(
      /StrictHostKeyChecking=yes .*UserKnownHostsFile=\S+ -o GlobalKnownHostsFile=\/dev\/null/,
    )
    expect(secrets).toEqual({ ansible_password: "pbs login password" })

    run.mockReset()
    run.mockResolvedValue(undefined)
    run.mockRejectedValueOnce(new Error("join failed"))
    await expect(
      cluster(configuration(), undefined, { mode: "join" }),
    ).rejects.toThrow("join failed")
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster.yml",
      "cluster-revoke.yml",
    ])
  })

  it("takes the grant away when pve-next cannot be reached or a node's host key is blank, and refuses a blank PBS address or key first", async () => {
    keyLogsIn = false
    jest
      .mocked(withUnifiSession)
      .mockRejectedValueOnce(new Error("router unreachable"))
    await expect(
      cluster(configuration(), undefined, { mode: "join" }),
    ).rejects.toThrow()
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster-revoke.yml",
    ])

    run.mockClear()
    await expect(
      cluster(configuration({ "pve-node-2/ssh-host-key": "" }), undefined, {
        mode: "join",
      }),
    ).rejects.toThrow("pve-node-2 host key")
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster-revoke.yml",
    ])

    run.mockClear()
    await expect(
      cluster(configuration({ "pbs/ip": "  \n" }), undefined, {
        mode: "join",
      }),
    ).rejects.toThrow("pbs/ip item in 1Password is empty")
    await expect(
      cluster(configuration({ "pbs/ssh-host-key": "" }), undefined, {
        mode: "join",
      }),
    ).rejects.toThrow("pbs host key")
    expect(run).not.toHaveBeenCalled()
  })

  it("fails the run when the grant cannot be taken away, and a signal waits for that one cleanup", async () => {
    run.mockImplementation(async (playbook) => {
      if (String(playbook).endsWith("cluster-revoke.yml")) {
        throw new Error("PBS VM unreachable")
      }
    })
    await expect(
      cluster(configuration(), undefined, { mode: "join" }),
    ).rejects.toThrow("PBS VM unreachable")
    expect(
      run.mock.calls.filter((call) => call[0].endsWith("cluster-revoke.yml")),
    ).toHaveLength(1)

    run.mockReset()
    run.mockResolvedValue(undefined)
    let finishRevoke: () => void = () => undefined
    let revokeStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => (revokeStarted = resolve))
    const killed = jest.spyOn(process, "kill").mockImplementation(() => true)
    run.mockImplementation(async (playbook) => {
      if (String(playbook).endsWith("cluster.yml")) {
        process.listeners("SIGTERM").forEach((listener) => listener("SIGTERM"))
        process.listeners("SIGINT").forEach((listener) => listener("SIGINT"))
      } else {
        await new Promise<void>((resolve) => {
          finishRevoke = resolve
          revokeStarted()
        })
      }
    })
    const done = cluster(configuration(), undefined, { mode: "join" })
    await started
    expect(killed).not.toHaveBeenCalled()
    finishRevoke()
    await done
    await new Promise((resolve) => setImmediate(resolve))
    expect(
      run.mock.calls.filter((call) => call[0].endsWith("cluster-revoke.yml")),
    ).toHaveLength(1)
    expect(killed).toHaveBeenCalledTimes(2)
    killed.mockRestore()
  })

  it("hands the play the name each node must answer to", async () => {
    await cluster(configuration(), undefined, { mode: "check" })
    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_first_name: "pve-next",
      cluster_new_name: "node-b",
    })
  })

  it("never revokes after a check, or when pve-next holds two votes", async () => {
    await cluster(configuration(), undefined, { mode: "check" })
    process.env.PVE_CLUSTER_THIRD_VOTE = "two-votes"
    await cluster(configuration(), undefined, { mode: "join" })
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster.yml",
      "cluster.yml",
    ])
  })

  it("passes the router's reservations by address, only the reserved ones of the two nodes", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_reservations: { "192.0.2.5": { macs: ["aa:bb:cc:00:00:01"] } },
    })
  })

  it("hands the root password to the play only as a secret variable, never as a variable", async () => {
    await cluster(configuration(), undefined, { mode: "join" })

    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(secretVars).toMatchObject({
      cluster_first_root_password: NEXT_PASSWORD,
    })
    expect(JSON.stringify(vars)).not.toContain(NEXT_PASSWORD)
    expect(JSON.stringify(vars)).not.toContain("node two root password")
  })

  it("reads the PBS address for the check too and not for two votes", async () => {
    await cluster(configuration(), undefined, { mode: "check" })
    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_qdevice_host: "192.0.2.21",
    })

    process.env.PVE_CLUSTER_THIRD_VOTE = "two-votes"
    const twoVotes = configuration()
    await cluster(twoVotes, undefined, { mode: "join" })

    expect(
      (twoVotes.get as jest.Mock).mock.calls.map(([name]) => name),
    ).not.toContain("pbs/ip")
    expect(run.mock.calls[1][2]).toMatchObject({
      cluster_third_vote: "two-votes",
    })
  })

  it("passes the settings of the captain's environment", async () => {
    process.env.PVE_CLUSTER_NAME = "lab"
    process.env.PVE_CLUSTER_RESTRICT_LOCAL_LVM = "confirmed"
    process.env.PVE_CLUSTER_RESUME = "after-join"

    await cluster(configuration(), undefined, { mode: "join" })

    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_name: "lab",
      cluster_restrict_local_lvm: true,
      cluster_resume: true,
    })
  })

  it.each([
    ["an unknown mode", {}, { mode: "destroy" }, /Unknown mode/],
    [
      "pve-next as the new node",
      { PVE_NODE: "pve-next" },
      { mode: "check" },
      /cannot be pve-next/,
    ],
    [
      "an unknown third vote",
      { PVE_CLUSTER_THIRD_VOTE: "none" },
      { mode: "check" },
      /PVE_CLUSTER_THIRD_VOTE/,
    ],
    [
      "a resume mode that does not exist",
      { PVE_CLUSTER_RESUME: "yes" },
      { mode: "check" },
      /PVE_CLUSTER_RESUME/,
    ],
    [
      "a node item that names another",
      { PVE_NODE: "pve-node-3" },
      { mode: "check" },
      /not a node this repository reads/,
    ],
  ])(
    "refuses %s before it contacts the router or a node",
    async (_why, env, options, failure) => {
      Object.assign(process.env, env)
      await expect(
        cluster(configuration(), undefined, options),
      ).rejects.toThrow(failure)
      expect(withUnifiSession).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
    },
  )

  it("refuses a new node at the address of pve-next", async () => {
    await expect(
      cluster(configuration({ "pve-node-2/host": "192.0.2.5" }), undefined, {
        mode: "check",
      }),
    ).rejects.toThrow(/address of pve-next/)
    expect(run).not.toHaveBeenCalled()
  })

  it("stops with a deploy hint when pve-next accepts only the password", async () => {
    keyLogsIn = false

    await expect(
      cluster(configuration(), undefined, { mode: "join" }),
    ).rejects.toThrow(/Deploy it first/)
    expect(run.mock.calls.map((call) => call[0].split("/").pop())).toEqual([
      "cluster-revoke.yml",
    ])
  })
})
