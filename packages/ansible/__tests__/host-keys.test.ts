import { afterEach, describe, expect, jest, test } from "@jest/globals"
import {
  hurryTheWait,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type { MachineHost } from "@ha/ssh-public-keys"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import { join } from "node:path"
import { runPlaybook } from "../src/index"
import { needsAnsible } from "../testing/needs-ansible"

type Servers = Parameters<Parameters<typeof withSshServers>[0]>[0]

const runUntil = (
  signal: AbortSignal,
  playbook: string,
  hosts: MachineHost[],
) => runPlaybook(playbook, hosts, undefined, undefined, undefined, { signal })

/**
 * A play that writes a secret into a file named after the machine, and an account whose ansible.cfg
 * is as permissive as one can be: it turns the host key check off, twice, and keeps shared
 * connections at a path of its own.
 */
const playground = (servers: Servers) => {
  const folder = (name: string): string => {
    const path = join(servers.dir, name)
    mkdirSync(path, { recursive: true })
    return path
  }
  const playbook = join(servers.dir, "play.yml")
  writeFileSync(
    playbook,
    `- hosts: all
  gather_facts: false
  connection: ssh
  tasks:
    - ansible.builtin.raw: "echo '{{ secret }}' > '{{ folder }}/{{ inventory_hostname }}'"
`,
  )
  const shared = folder("cp")
  const config = join(servers.dir, "ansible.cfg")
  writeFileSync(
    config,
    `[defaults]
host_key_checking = False
[ssh_connection]
ssh_args = -C -o ControlMaster=auto -o ControlPersist=60s -o StrictHostKeyChecking=no
control_path = ${shared}/%%C
`,
  )
  process.env.ANSIBLE_CONFIG = config
  process.env.ANSIBLE_HOME = folder("ansible")
  let runs = 0
  /** Runs the play, and says which machines the secret reached and why the run failed, if it did. */
  const deploy = async (hosts: MachineHost[], signal?: AbortSignal) => {
    const reached = folder(`run-${++runs}`)
    const failure = await runPlaybook(
      playbook,
      hosts,
      { folder: reached },
      undefined,
      { secret: "value-of-a-deploy" },
      { signal },
    ).then(
      () => undefined,
      (error: Error) => error,
    )
    return { reached: readdirSync(reached).sort(), failure }
  }
  /** What a deploy did before the check: it signs in to whatever answers and leaves the connection open. */
  const leaveConnectionsOpen = (addresses: string[]) => {
    execFileSync(
      "ansible-playbook",
      [
        ...["--inventory", `${addresses.join(",")},`],
        ...["--extra-vars", JSON.stringify({ folder: "/tmp", secret: "" })],
        ...["--extra-vars", `folder=${folder("before")}`],
        playbook,
      ],
      { env: { ...process.env, ANSIBLE_HOST_KEY_CHECKING: "False" } },
    )
    expect(readdirSync(shared)).toHaveLength(addresses.length)
  }
  const closeConnections = () =>
    readdirSync(shared).forEach((name) =>
      execFileSync("ssh", ["-S", join(shared, name), "-O", "exit", "x"], {
        stdio: "ignore",
      }),
    )
  return { playbook, deploy, leaveConnectionsOpen, closeConnections }
}

const withPlayground = (
  body: (
    servers: Servers,
    play: ReturnType<typeof playground>,
  ) => Promise<void>,
) =>
  withSshServers(async (servers) => {
    const saved = { ...process.env }
    const play = playground(servers)
    const ownTemp = join(servers.dir, "t")
    mkdirSync(ownTemp)
    // Jest gives a test a copy of process.env, so a TMPDIR set here would not move os.tmpdir(), and
    // the folders of runs in the test files beside this one would show up in leftovers().
    const temp = jest.spyOn(os, "tmpdir").mockReturnValue(ownTemp)
    try {
      await body(servers, play)
    } finally {
      temp.mockRestore()
      play.closeConnections()
      process.env = saved
    }
  })

afterEach(() => {
  jest.restoreAllMocks()
})

/**
 * The folders a run left in the temporary folder withPlayground sets for one test. Where that path
 * is longer than a socket allows, as on macOS, the runner uses /tmp and nothing shows here.
 */
const leftovers = () =>
  readdirSync(os.tmpdir()).filter((name) => name.startsWith("ssh-pin-"))

needsAnsible(describe)("a playbook run against SSH servers", () => {
  test(
    "one refused key stops the run for every machine, and says which key and what to do",
    () =>
      withPlayground(async (servers, { deploy }) => {
        const right = await servers.serve("tailscale", "192.0.2.1")
        const rebuilt = await servers.serve("pihole2", "192.0.2.2")
        const saved = rebuilt.host
        await rebuilt.rebuild()

        const { reached, failure } = await deploy([right.host, saved])

        expect(reached).toEqual([])
        expect([right.signIns(), rebuilt.signIns()]).toEqual([0, 0])
        const fingerprint = (key: string) =>
          execFileSync("ssh-keygen", ["-lf", "-"], {
            input: key,
            encoding: "utf8",
          }).split(" ")[1]
        expect(failure?.name).toBe("HostKeyRefused")
        expect(failure?.message).toContain(
          `pihole2 (192.0.2.2): saved ${fingerprint(saved.hostKey)}, presented ${fingerprint(rebuilt.host.hostKey)}`,
        )
        expect(failure?.message).toContain("scripts/bin/save-host-key pihole2")
        expect(failure?.message).not.toContain("tailscale")
        expect(leftovers()).toEqual([])

        const next = await deploy([right.host, rebuilt.host])
        expect(next.failure).toBeUndefined()
        expect(next.reached).toEqual(["192.0.2.1", "192.0.2.2"])
        expect(readFileSync(servers.accountKnownHosts, "utf8")).toBe("")
        expect(leftovers()).toEqual([])
      }),
    60_000,
  )

  /**
   * The rule: no sign-in and no value reaches a machine that did not present the saved key, and one
   * that did not keeps both from every machine of the run.
   *
   * It runs every case of one to three machines, each of which either holds the saved key, holds
   * another, is off, has no saved key, or is off at the check and answers with another key by the
   * time Ansible connects, and all of them again while connections an unchecked run opened are still
   * there.
   */
  const states = ["right", "wrong", "off", "unsaved", "late"] as const
  type State = (typeof states)[number]
  const cases = [1, 2, 3].reduce<{ all: State[][]; longest: State[][] }>(
    ({ all, longest }) => {
      const longer = longest.flatMap((one) =>
        states.map((state) => [...one, state]),
      )
      return { all: [...all, ...longer], longest: longer }
    },
    { all: [], longest: [[]] },
  ).all

  test.each([
    ["no connection is open", false],
    ["an unchecked run left its connections open", true],
  ])(
    "no value reaches a machine that did not present its saved key when %s",
    (_when, open) =>
      withPlayground(
        async (servers, { deploy, leaveConnectionsOpen, closeConnections }) => {
          const places = [1, 2, 3]
          const serve = (kind: string, addresses: string) =>
            Promise.all(
              places.map((place) =>
                servers.serve(`${kind}-${place}`, `${addresses}${place}`),
              ),
            )
          const right = await serve("right", "192.0.2.")
          const wrong = await serve("wrong", "198.51.100.")
          const late = await serve("late", "203.0.113.")
          const off = await serve("off", "192.0.2.10")
          await Promise.all(off.map((server) => server.stop()))
          const another = (await servers.serve("another", "192.0.2.200")).host
            .hostKey
          const hostOf: Record<State, (place: number) => MachineHost> = {
            right: (place) => right[place]!.host,
            wrong: (place) => ({ ...wrong[place]!.host, hostKey: another }),
            late: (place) => ({ ...late[place]!.host, hostKey: another }),
            off: (place) => off[place]!.host,
            unsaved: (place) => ({ ...right[place]!.host, hostKey: "" }),
          }
          servers.silentAtTheCheck("203.0.113.")
          const untrusted = [...wrong, ...late]
          if (open) {
            leaveConnectionsOpen(
              [...right, ...untrusted].map(({ address }) => address),
            )
          }
          const before = [...right, ...untrusted].map((one) => one.signIns())

          const goesOn = (combination: State[]) =>
            combination.every((state) => state === "right")
          const run = async (combination: State[]) => {
            const { reached, failure } = await deploy(
              combination.map((state, place) => hostOf[state](place)),
            )
            expect({ combination, reached }).toEqual({
              combination,
              reached: goesOn(combination)
                ? combination.map((_, place) => right[place]!.address)
                : [],
            })
            expect(failure === undefined).toBe(goesOn(combination))
          }
          const inTurns = async (combinations: State[][]) => {
            for (let next = 0; next < combinations.length; next += 4) {
              await Promise.all(combinations.slice(next, next + 4).map(run))
            }
          }
          hurryTheWait()
          await inTurns(cases.filter((combination) => !goesOn(combination)))
          // Before any run that signs in: these signed in nowhere, right machines included.
          expect([...right, ...untrusted].map((one) => one.signIns())).toEqual(
            before,
          )
          await inTurns(cases.filter(goesOn))
          closeConnections()
        },
      ),
    300_000,
  )

  test.each([
    ["its saved key lets the whole run go on", false],
    ["another key stops the whole run", true],
  ])(
    "a machine of several that comes back while it is waited for: %s",
    (_what, rebuilt) =>
      withPlayground(async (servers, { deploy }) => {
        const first = await servers.serve("pihole", "192.0.2.1")
        const second = await servers.serve("pihole2", "192.0.2.2")
        const saved = [first.host, second.host]
        await second.stop()
        const said = jest.spyOn(process.stderr, "write").mockReturnValue(true)

        const running = servers.alongside((signal) => deploy(saved, signal))
        await running.until(() => said.mock.calls.length > 0)
        expect(said.mock.calls[0]![0]).toBe(
          "Waiting up to 60 seconds for pihole2 to answer ssh\n",
        )
        expect(first.signIns()).toBe(0)
        await (rebuilt ? second.rebuild() : second.start())
        const { reached, failure } = await running

        expect(failure?.name).toBe(rebuilt ? "HostKeyRefused" : undefined)
        expect(reached).toEqual(rebuilt ? [] : ["192.0.2.1", "192.0.2.2"])
        expect(first.signIns() > 0).toBe(!rebuilt)
        expect(second.signIns() > 0).toBe(!rebuilt)
      }),
    100_000,
  )

  // Only one that runs on a single machine starts at once.
  test.each([false, true])(
    "the saved key of another machine of the run is not taken before a run whose uninterruptible is %s",
    (uninterruptible) =>
      withPlayground(async (servers) => {
        const first = await servers.serve("pihole", "192.0.2.1")
        const second = await servers.serve("pihole2", "192.0.2.2")
        servers.leadTo(first.address, second.address)
        const reached = join(servers.dir, "reached")
        mkdirSync(reached)

        await expect(
          runPlaybook(
            join(servers.dir, "play.yml"),
            [first.host, second.host],
            { folder: reached, secret: "" },
            undefined,
            undefined,
            { uninterruptible },
          ),
        ).rejects.toThrow("pihole (192.0.2.1)")

        expect(readdirSync(reached)).toEqual([])
        expect([first.signIns(), second.signIns()]).toEqual([0, 0])
      }),
    60_000,
  )

  test(
    "Ansible itself does not take the saved key of another machine of the run",
    () =>
      withPlayground(async (servers) => {
        const first = await servers.serve("pihole", "192.0.2.1")
        const second = await servers.serve("pihole2", "192.0.2.2")
        const reached = join(servers.dir, "reached")
        mkdirSync(reached)
        const checked = join(servers.dir, "checked")
        const goAhead = join(servers.dir, "go-ahead")
        const playbook = join(servers.dir, "after.yml")
        writeFileSync(
          playbook,
          `- hosts: all
  gather_facts: false
  connection: ssh
  tasks:
    - ansible.builtin.file: { path: "${checked}", state: touch }
      delegate_to: localhost
      connection: local
      run_once: true
    - ansible.builtin.wait_for: { path: "${goAhead}", timeout: 30 }
      delegate_to: localhost
      connection: local
      run_once: true
    - ansible.builtin.raw: "echo here > '${reached}/{{ inventory_hostname }}'"
`,
        )

        const running = servers.alongside((signal) =>
          runUntil(signal, playbook, [first.host, second.host]),
        )
        await running.until(() => existsSync(checked))
        servers.leadTo(first.address, second.address)
        writeFileSync(goAhead, "")
        await expect(running).rejects.toThrow()

        // Only the machine that answered at its own address.
        expect(readdirSync(reached)).toEqual(["192.0.2.2"])
        expect([first.signIns(), second.signIns()]).toEqual([0, 1])
      }),
    100_000,
  )

  test(
    "a machine is known by its key whatever name the account's settings give it",
    () =>
      withPlayground(async (servers, { deploy }) => {
        const old = await servers.serve("pihole", "192.0.2.1")
        const renamed = { ...old.host, address: "pihole.example" }
        servers.leadTo(renamed.address, old.address)

        expect(await deploy([renamed])).toEqual({
          reached: ["pihole.example"],
          failure: undefined,
        })
      }),
    60_000,
  )

  test(
    "a machine that restarts during the run is waited for, and its connection is not shared with another run",
    () =>
      withPlayground(async (servers, { deploy }) => {
        const server = await servers.serve("k8s-main", "192.0.2.1")
        await server.stop()
        const playbook = join(servers.dir, "wait.yml")
        const reached = join(servers.dir, "waited")
        const asked = join(servers.dir, "asked")
        writeFileSync(
          playbook,
          `- hosts: all
  gather_facts: false
  connection: ssh
  tasks:
    - ansible.builtin.file: { path: "${asked}", state: touch }
      delegate_to: localhost
      connection: local
    - ansible.builtin.wait_for_connection: { sleep: 1, timeout: 30 }
    - ansible.builtin.raw: "echo up > ${reached}"
`,
        )
        const running = servers.alongside((signal) =>
          runUntil(signal, playbook, [server.host]),
        )
        await running.until(() => existsSync(asked))
        await server.start()
        await running

        expect(readFileSync(reached, "utf8").trim()).toBe("up")
        rmSync(reached)
        expect(leftovers()).toEqual([])
        expect((await deploy([server.host])).failure).toBeUndefined()
        expect(server.signIns()).toBeGreaterThanOrEqual(2)
      }),
    100_000,
  )

  // HOO-1506, "Print no address": a run that hides its hosts says which one was refused or silent by name.
  test.each(["wrong", "silent"])(
    "a quiet run with a %s machine names it without an address",
    (state) =>
      withPlayground(async (servers, { playbook }) => {
        const right = await servers.serve("tailscale", "192.0.2.1")
        const other = await servers.serve("pihole2", "192.0.2.2")
        const saved = other.host
        if (state === "wrong") await other.rebuild()
        else {
          await other.stop()
          hurryTheWait()
        }

        const failure: Error = await runPlaybook(
          playbook,
          [right.host, saved],
          { folder: servers.dir, secret: "" },
          undefined,
          undefined,
          { quiet: true },
        ).then(
          () => new Error("the run went on"),
          (error) => error,
        )

        expect(failure.message).toContain(
          state === "wrong" ? "pihole2: saved SHA256:" : "pihole2: no answer",
        )
        expect(failure.message).not.toContain("192.0.2.")
        expect([right.signIns(), other.signIns()]).toEqual([0, 0])
      }),
    60_000,
  )

  test(
    "a delegated machine is checked like the others",
    () =>
      withPlayground(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const witness = await servers.serve("pbs", "192.0.2.2")
        const saved = witness.host
        const playbook = join(servers.dir, "delegate.yml")
        const reached = join(servers.dir, "delegated")
        writeFileSync(
          playbook,
          `- hosts: all
  gather_facts: false
  connection: ssh
  tasks:
    - ansible.builtin.raw: "echo here > ${reached}"
      delegate_to: 192.0.2.2
`,
        )
        const run = () =>
          runPlaybook(playbook, [node.host], {}, undefined, undefined, {
            delegates: [saved],
          })
        await run()
        expect(readFileSync(reached, "utf8").trim()).toBe("here")

        rmSync(reached)
        await witness.rebuild()
        const signIns = node.signIns()
        await expect(run()).rejects.toThrow("pbs (192.0.2.2)")
        expect(existsSync(reached)).toBe(false)
        expect(node.signIns()).toBe(signIns)
      }),
    60_000,
  )

  test(
    "options of the caller's own cannot loosen the check",
    () =>
      withPlayground(async (servers) => {
        const server = await servers.serve("pbs", "192.0.2.1")
        const saved = server.host
        await server.rebuild()
        const loose =
          "-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"
        const run = () =>
          runPlaybook(join(servers.dir, "play.yml"), [saved], {
            folder: servers.dir,
            secret: "",
            ansible_host_key_checking: false,
            ansible_ssh_args: loose,
            ansible_ssh_common_args: loose,
          })
        await expect(run()).rejects.toThrow("ssh refused a host key")
        servers.silentAtTheCheck(saved.address)
        await expect(run()).rejects.toThrow()
        expect(server.signIns()).toBe(0)
      }),
    60_000,
  )
})

describe("the machines runPlaybook is given", () => {
  const key = `ssh-ed25519 ${Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 7),
  ]).toString("base64")}`

  // A stand-in for both programs, so that a run that starts either one is seen.
  const started = async (hosts: Parameters<typeof runPlaybook>[1]) => {
    const folder = join(os.tmpdir(), `machines-${process.hrtime.bigint()}`)
    mkdirSync(folder)
    for (const program of ["ssh", "ansible-playbook"]) {
      writeFileSync(
        join(folder, program),
        `#!/bin/sh\necho ${program} >> '${folder}/ran'\n`,
        { mode: 0o755 },
      )
    }
    const playbook = join(folder, "play.yml")
    writeFileSync(playbook, "- hosts: all\n  vars_files: [trust.yml]\n")
    writeFileSync(join(folder, "trust.yml"), "some_other_setting: true\n")
    const path = process.env.PATH
    process.env.PATH = `${folder}:${path}`
    try {
      const failure = await runPlaybook(playbook, hosts).then(
        () => "",
        (error: Error) => error.message,
      )
      return { failure, ran: existsSync(join(folder, "ran")) }
    } finally {
      process.env.PATH = path
      rmSync(folder, { recursive: true })
    }
  }
  const host = { machine: "pihole2", address: "192.0.2.9", hostKey: key }

  test.each([
    ["no key", { ...host, hostKey: "" }, "The host key given for pihole2"],
    [
      "something else than a key",
      { ...host, hostKey: "SHA256:notakey" },
      "The host key given for pihole2",
    ],
    [
      "a key cut short",
      { ...host, hostKey: key.slice(0, -8) },
      "The host key given for pihole2",
    ],
    [
      "two keys",
      { ...host, hostKey: `${key}\n${key}` },
      "The host key given for pihole2",
    ],
    ["no address", { ...host, address: "" }, "The address of pihole2"],
    [
      "an address that stands for others",
      { ...host, address: "192.0.2.*" },
      "The address of pihole2",
    ],
    [
      "an address that is an ssh option",
      { ...host, address: "-oProxyCommand=x" },
      "The address of pihole2",
    ],
  ])(
    "with %s are refused before any program starts",
    async (_what, one, said) => {
      const { failure, ran } = await started([one])
      expect(failure).toContain(said)
      expect(ran).toBe(false)
    },
  )

  test("with a bare address are refused before any program starts", async () => {
    // @ts-expect-error A caller that has no host key must not compile.
    const { failure, ran } = await started(["192.0.2.9"])
    expect(failure).toContain("Nothing was sent")
    expect(ran).toBe(false)
  })

  test("are refused when two share an address and hold different keys", async () => {
    const other = {
      ...host,
      machine: "tailscale",
      hostKey: key.replace("BwcH", "CAgI"),
    }
    const { failure, ran } = await started([host, other])
    expect(failure).toContain("pihole2 and tailscale have the same address")
    expect(ran).toBe(false)
  })

  test("cannot be left to a play that does not check them itself", async () => {
    const { failure, ran } = await started({ playChecks: ["192.0.2.9"] })
    expect(failure).toContain("does not check the host key itself")
    expect(ran).toBe(false)
  })
})
