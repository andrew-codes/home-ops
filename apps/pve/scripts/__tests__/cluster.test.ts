import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  checkHostKeys,
  withPinnedPasswordLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import { listKnownClients, withUnifiSession } from "@ha/unifi-client"
import { execFileSync } from "child_process"
import { EventEmitter } from "events"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import path from "path"

import cluster from "../cluster"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  checkHostKeys: jest.fn(),
  withPinnedPasswordLogin: jest.fn(),
  withSshPublicKeyIdentities: jest.fn(),
}))
jest.mock("@ha/unifi-client", () => ({
  createHttpsTransport: jest.fn(() => ({})),
  withUnifiSession: jest.fn(),
  listKnownClients: jest.fn(),
  trustedFingerprint: jest.requireActual("@ha/unifi-client").trustedFingerprint,
}))

// Intent: pve:cluster-check and pve:cluster-join read both nodes from 1Password (pve-next and
// pve-node-2), keep the passwords off the command line, read the router's reservations and hand the
// play the cluster name (home) and the PBS VM that holds the third vote.
// A join always ends with the setup key taken away from the PBS VM, once the play has stopped.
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
  "pve-next/ssh-host-key": `${standInHostKey("pve-next")} pve-next`,
  "pve-node-2/ssh-host-key": standInHostKey("pve-node-2"),
  "pbs/ssh-host-key": standInHostKey("pbs"),
  "proxmox-ssh-key/public": `${KEY}\n`,
  "pbs/ip": "192.0.2.21",
  "pbs/username": "pbs-login\n",
  "pbs/password": "pbs login password",
  "unifi/ip": "192.0.2.1",
  "unifi/tls-fingerprint": "aa".repeat(32),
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

const first = {
  machine: "pve-next",
  address: "192.0.2.5",
  hostKey: standInHostKey("pve-next"),
}
const second = {
  machine: "pve-node-2",
  address: "192.0.2.6",
  hostKey: standInHostKey("pve-node-2"),
}
const pbs = {
  machine: "pbs",
  address: "192.0.2.21",
  hostKey: standInHostKey("pbs"),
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
    .mocked(withPinnedPasswordLogin)
    .mockImplementation((async (user, host, use) =>
      use({ pinned: `${user}@${host.address} ${host.hostKey}` })) as never)
  run.mockResolvedValue(undefined)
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
  process.env = { ...originalEnv, UNIFI_TLS_FINGERPRINT: "aa".repeat(32) }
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
    await cluster(configuration(), undefined, { mode: "check" })

    const pinned = jest
      .mocked(withSshPublicKeyIdentities)
      .mock.calls.map(([, , , isolation]) => [
        isolation.destination,
        isolation.host,
      ])
    expect(pinned).toEqual([
      ["root@192.0.2.5", first],
      ["root@192.0.2.6", second],
    ])
    const vars = run.mock.calls.find(([name]) =>
      String(name).endsWith("cluster.yml"),
    )?.[2]
    expect(vars?.cluster_pbs_host_key).toBe(standInHostKey("pbs"))
  })

  it("checks all three machines before the first login", async () => {
    jest
      .mocked(checkHostKeys)
      .mockRejectedValueOnce(new Error("ssh refused a host key"))

    await expect(
      cluster(configuration(), undefined, { mode: "join" }),
    ).rejects.toThrow("ssh refused a host key")

    expect(checkHostKeys).toHaveBeenCalledWith([first, second, pbs])
    expect(withPinnedPasswordLogin).not.toHaveBeenCalled()
    expect(withSshPublicKeyIdentities).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    "pve-next/ssh-host-key",
    "pve-node-2/ssh-host-key",
    "pbs/ssh-host-key",
  ])("refuses a blank %s before any login", async (name) => {
    await expect(
      cluster(
        configuration({
          [name]: " \n",
          "proxmox-firstmate-ssh/host-key-pve-next": "",
          "proxmox-firstmate-ssh/host-key-pve-node-2": "",
          "pbs-firstmate-ssh/host-key": "",
        }),
        undefined,
        { mode: "check" },
      ),
    ).rejects.toThrow("No SSH host key is saved for")
    expect(withSshPublicKeyIdentities).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  // HOO-612 finding operator-pin-order: the router's pin is one of the pins checked before any session opens.
  it.each([
    [
      "a blank saved router fingerprint",
      { "unifi/tls-fingerprint": " \n" },
      {},
      "unifi/tls-fingerprint",
    ],
    [
      "an environment fingerprint that is not the saved one",
      {},
      { UNIFI_TLS_FINGERPRINT: "bb".repeat(32) },
      "differs from the fingerprint saved",
    ],
  ])(
    "refuses %s before any login or router session",
    async (_why, saved, env, failure) => {
      Object.assign(process.env, env)
      await expect(
        cluster(configuration(saved), undefined, { mode: "check" }),
      ).rejects.toThrow(failure)
      expect(withSshPublicKeyIdentities).not.toHaveBeenCalled()
      expect(withUnifiSession).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
    },
  )

  it("plays cluster.yml on pve-next and the new node with the name home and the PBS VM", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    const [playbook, hosts, vars] = run.mock.calls[0]
    expect(playbook).toMatch(/src\/deploy\/cluster\.yml$/)
    expect(hosts).toEqual([first, second])
    expect(run.mock.calls[0][5]).toEqual({ delegates: [pbs] })
    expect(vars).toMatchObject({
      cluster_name: "home",
      cluster_first_host: "192.0.2.5",
      cluster_new_host: "192.0.2.6",
      cluster_qdevice_host: "192.0.2.21",
      cluster_restrict_local_lvm: false,
    })
  })

  // Review finding ssh-isolation: both inventory hosts shared pve-next's control connection.
  it("gives each node its own ssh connection, chosen per host by the play", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    const vars = run.mock.calls[0][2]
    expect(vars?.cluster_ssh).toEqual({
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
    expect(vars?.ansible_ssh_common_args).toBeUndefined()
  })

  it("hands the play the name each node must answer to", async () => {
    await cluster(configuration(), undefined, { mode: "check" })
    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_first_name: "pve-next",
      cluster_new_name: "node-b",
    })
  })

  it("passes the router's reservations by address, only the reserved ones of the two nodes", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_reservations: { "192.0.2.5": { macs: ["aa:bb:cc:00:00:01"] } },
    })
  })

  it("hands the root password to the play only as a secret variable, never as a variable", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(secretVars).toMatchObject({
      cluster_first_root_password: NEXT_PASSWORD,
    })
    expect(JSON.stringify(vars)).not.toContain(NEXT_PASSWORD)
    expect(JSON.stringify(vars)).not.toContain("node two root password")
  })

  it("gives the play the PBS address, and refuses a blank one before any login", async () => {
    await cluster(configuration(), undefined, { mode: "check" })
    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_qdevice_host: "192.0.2.21",
    })

    await expect(
      cluster(configuration({ "pbs/ip": "  \n" }), undefined, {
        mode: "check",
      }),
    ).rejects.toThrow('"pbs/ip" in 1Password')
  })

  it("passes the settings of the captain's environment", async () => {
    process.env.PVE_CLUSTER_NAME = "lab"
    process.env.PVE_CLUSTER_RESTRICT_LOCAL_LVM = "confirmed"

    await cluster(configuration(), undefined, { mode: "check" })

    expect(run.mock.calls[0][2]).toMatchObject({
      cluster_name: "lab",
      cluster_restrict_local_lvm: true,
    })
  })

  it.each([
    ["a mode it does not have", {}, { mode: "form" }, /Unknown mode/],
    ["a run without a mode", {}, {}, /Unknown mode/],
    [
      "pve-next as the new node",
      { PVE_NODE: "pve-next" },
      { mode: "check" },
      /cannot be pve-next/,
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
      cluster(configuration(), undefined, { mode: "check" }),
    ).rejects.toThrow(/deploy the node first/)
    expect(run).not.toHaveBeenCalled()
  })

  it("hands the play a PBS login pinned to the saved key, its password only as a secret", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(vars?.cluster_pbs_login).toEqual({
      pinned: `pbs-login@192.0.2.21 ${values["pbs/ssh-host-key"]}`,
      ansible_user: "pbs-login",
    })
    expect(secretVars).toMatchObject({
      cluster_pbs_password: "pbs login password",
    })
    expect(JSON.stringify(vars)).not.toContain("pbs login password")
  })

  it("only checks in check mode: one play, told to check, and nothing on the PBS VM to take back", async () => {
    await cluster(configuration(), undefined, { mode: "check" })

    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0][2]).toMatchObject({ cluster_mode: "check" })
  })
})

describe("cluster join", () => {
  const join = (): Promise<void> =>
    cluster(configuration(), undefined, { mode: "join" })
  const played = (): string[] =>
    run.mock.calls.map(([playbook]) => playbook.replace(/^.*\//, ""))
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  // Yarn's loader replaces process.emit with one bound to jest's own process object, which has none
  // of the listeners a test's code registers.
  const deliver = (name: NodeJS.Signals): boolean =>
    EventEmitter.prototype.emit.call(process, name, name)
  const programsBelow = (root: number): number[] => {
    const processes = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
    const found = [root]
    for (const parent of found) {
      found.push(
        ...processes.filter(([, ppid]) => ppid === parent).map(([pid]) => pid),
      )
    }
    return found.slice(1)
  }
  const listeners = (): number[] =>
    signals.map((name) => process.listenerCount(name))

  it("forms the cluster, then takes the setup key away over the pinned PBS login", async () => {
    await join()

    expect(played()).toEqual(["cluster.yml", "cluster-revoke.yml"])
    const [form, revoke] = run.mock.calls
    expect(form[2]).toMatchObject({
      cluster_mode: "join",
      cluster_first_host_key: values["pve-next/ssh-host-key"].replace(
        " pve-next",
        "",
      ),
      cluster_new_host_key: values["pve-node-2/ssh-host-key"],
    })
    expect(revoke[1]).toEqual([pbs])
    expect(revoke[2]).toEqual(form[2]?.cluster_pbs_login)
    expect(revoke[4]).toEqual({ ansible_password: "pbs login password" })
  })

  it("takes the setup key away after a join that failed, and still reports the failure", async () => {
    run.mockRejectedValueOnce(new Error("pvecm add did not finish"))

    await expect(join()).rejects.toThrow("pvecm add did not finish")
    expect(played()).toEqual(["cluster.yml", "cluster-revoke.yml"])
  })

  it.each([
    ["a finished join", undefined],
    ["a failed join", new Error("pvecm add did not finish")],
  ])(
    "says when the setup key may still be there after %s and how to take it away",
    async (_why, failure) => {
      if (failure) run.mockRejectedValueOnce(failure)
      else run.mockResolvedValueOnce(undefined)
      run.mockRejectedValueOnce(new Error("unreachable"))

      const error = await join().catch((caught: Error) => caught)
      const message = (error as Error).message
      expect(message).toMatch(/stops working by itself 15 minutes/)
      expect(message).toMatch(/pbs:deploy-qdevice/)
      if (failure) expect(message).toContain(failure.message)
    },
  )

  // The key is taken away only once the play is gone, and a second Ctrl-C does not cut that short.
  it.each(signals)(
    "on %s stops the play, waits for it to end and only then takes the setup key away",
    async (name) => {
      const before = listeners()
      const order: string[] = []
      run.mockImplementationOnce(
        async (_playbook, _hosts, _vars, _key, _secrets, options) =>
          new Promise<void>((_resolve, reject) => {
            const signal = options?.signal as AbortSignal
            signal.addEventListener("abort", () => {
              order.push("play told to stop")
              setTimeout(() => {
                order.push("play ended")
                reject(signal.reason)
              }, 20)
            })
            setImmediate(() => deliver(name))
          }),
      )
      run.mockImplementationOnce(async () => {
        order.push("key taken away")
        deliver(name)
        order.push("still running")
      })

      await expect(join()).rejects.toThrow("The join was interrupted")
      expect(order).toEqual([
        "play told to stop",
        "play ended",
        "key taken away",
        "still running",
      ])
      expect(listeners()).toEqual(before)
    },
  )

  // Node reports a line it could not write as an error on the stream, and ends when nothing listens.
  it("takes the setup key away when the terminal is closed and no output can be written", async () => {
    const survived: string[] = []
    const writeToNobody = (during: string): void => {
      for (const output of [process.stdout, process.stderr]) {
        output.emit("error", new Error("write EPIPE"))
      }
      survived.push(during)
    }
    run.mockImplementationOnce(
      async (_playbook, _hosts, _vars, _key, _secrets, options) => {
        deliver("SIGHUP")
        writeToNobody("the join")
        options?.signal?.throwIfAborted()
      },
    )
    run.mockImplementationOnce(async () => writeToNobody("the removal"))

    await expect(join()).rejects.toThrow("The join was interrupted")
    expect(survived).toEqual(["the join", "the removal"])
  })

  // As nx stops a task: every program below it gets the signal, then the task itself.
  it("takes the setup key away to the end when the interrupt comes while it does", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "revoke-interrupted-"))
    const mark = (name: string): string => path.join(folder, name)
    writeFileSync(
      mark("ansible-playbook"),
      `#!/bin/sh\necho $$ > "${mark("started")}"\nsleep 1\necho gone > "${mark("gone")}"\n`,
      { mode: 0o755 },
    )
    process.env.PATH = `${folder}:${process.env.PATH}`
    run.mockResolvedValueOnce(undefined)
    run.mockImplementationOnce(
      jest.requireActual<typeof import("@ha/ansible")>("@ha/ansible")
        .runPlaybook,
    )
    try {
      const joined = join()
      while (!existsSync(mark("started"))) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      for (const pid of programsBelow(process.pid)) {
        try {
          process.kill(pid, "SIGTERM")
        } catch {
          // ps, which listed itself, has ended.
        }
      }
      deliver("SIGINT")

      await joined
      expect(existsSync(mark("gone"))).toBe(true)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }, 30_000)

  it("does not start the join on a node that takes no operator key", async () => {
    keyLogsIn = false
    await expect(join()).rejects.toThrow(/deploy the node first/)
    expect(played()).not.toContain("cluster.yml")
  })
})
