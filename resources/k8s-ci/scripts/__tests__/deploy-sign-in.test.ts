import { endGroup } from "@ha/ansible"
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type {
  Alongside,
  SshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import { execFileSync } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import deploy from "../deploy"
import { closeConnections } from "../ssh-session"
import { network } from "../vm"

// Intent (HOO-1055): "When the CI machine's SSH host key is not the trusted one, resource-k8s-ci
// deploy stops at once and says the host key was refused, while it still waits through a short SSH
// outage."
//
// This runs the deploy itself against a real sshd. Its play is the real one up to the first step on
// the machine, which here only says that the sign-in worked.

const mockRun = {
  deploymentDir: "",
  vars: {},
  controlFolder: "",
  signal: undefined as AbortSignal | undefined,
  /** The plays of the deploy, in turn. */
  plays: [] as ChildProcess[],
  /** Those whose output is open. Ansible can hold it after the play's shell has ended. */
  open: new Set<ChildProcess>(),
  /** What the plays said. They write to this computer's own terminal, where no test can read it. */
  said: "",
  /** A play whose Ansible has ended waits for this file before the deploy hears of it. */
  heldBy: undefined as string | undefined,
}
jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process")
  return {
    ...actual,
    spawn: (command: string, args: string[], options: SpawnOptions) => {
      if (command !== "/bin/sh") return actual.spawn(command, args, options)
      mockRun.signal?.throwIfAborted()
      const [flag, script] = args
      const held = mockRun.heldBy
        ? `${script}\nstatus=$?\nuntil [ -e '${mockRun.heldBy}' ]; do sleep 0.05; done\nexit $status`
        : script
      const play = actual.spawn(command, [flag, held], {
        ...options,
        stdio: ["ignore", "pipe", "pipe"],
        // The play leads a process group, so that one signal ends the shell and Ansible.
        detached: true,
      })
      for (const stream of [play.stdout, play.stderr]) {
        stream.setEncoding("utf8").on("data", (text: string) => {
          mockRun.said += text
        })
      }
      mockRun.plays.push(play)
      mockRun.open.add(play)
      play.once("close", () => mockRun.open.delete(play))
      return play
    },
  }
})
jest.mock("../paths", () => ({
  get deploymentDir() {
    return mockRun.deploymentDir
  },
  kubeconfigPath: "/dev/null",
}))
jest.mock("@ha/ansible", () => {
  const { buildPlaybookCommand, endGroup } = jest.requireActual("@ha/ansible")
  return {
    endGroup,
    buildPlaybookCommand: (
      playbook: string,
      hosts: string[],
      vars: Record<string, unknown>,
    ) => {
      mockRun.controlFolder = path.dirname(String(vars.ssh_control_path))
      return buildPlaybookCommand(playbook, hosts, { ...vars, ...mockRun.vars })
    },
  }
})
jest.mock("@ha/logger", () => ({ logger: { warn: jest.fn() } }))
jest.mock("../vm", () => {
  const actual = jest.requireActual("../vm")
  return { ...actual, network: { ...actual.network, address: "192.0.2.1" } }
})

const source = path.join(__dirname, "../../src")

const withCiMachine = (
  body: (
    server: Awaited<ReturnType<SshServers["serve"]>>,
    trust: (hostKey?: string) => void,
    run: (
      waitSeconds?: number,
      slowSsh?: boolean,
    ) => Alongside<{
      failure: string
      output: string
      /** How ansible-playbook ended, for each play. */
      statuses: (number | null)[]
    }>,
    knownHosts: string,
    printed: () => string,
    goAhead: () => void,
    /** Keeps the end of each play from the deploy until the test calls what this returns. */
    hold: () => () => void,
  ) => Promise<void>,
  tasks: (goAhead: string) => object[] = () => [
    { "ansible.builtin.raw": "echo signed-in" },
  ],
) =>
  withSshServers(async (servers) => {
    fs.cpSync(source, path.join(servers.dir, "src"), { recursive: true })
    mockRun.deploymentDir = path.join(servers.dir, "src/deployment")
    const playbook = path.join(mockRun.deploymentDir, "deploy.yml")
    const mark = path.join(servers.dir, "go-ahead")
    const [play] = parse(fs.readFileSync(playbook, "utf8"))
    fs.writeFileSync(
      playbook,
      JSON.stringify([{ ...play, tasks: tasks(mark) }]),
    )
    const knownHosts = path.join(servers.dir, "known_hosts")
    mockRun.said = ""
    mockRun.heldBy = undefined
    const spy = jest
      .spyOn(process.stderr, "write")
      .mockImplementation((text) => {
        mockRun.said += text
        return true
      })
    const printed = () => mockRun.said
    const server = await servers.serve("k8s-ci", network.address)
    // What ssh says decides here, and an account can have told it to say nothing.
    fs.appendFileSync(servers.config, "  LogLevel QUIET\n")
    await body(
      server,
      (hostKey) =>
        fs.writeFileSync(
          knownHosts,
          hostKey ? `${network.address} ${hostKey}\n` : "",
        ),
      (waitSeconds, slowSsh) =>
        servers.alongside(async (signal) => {
          if (slowSsh) servers.slowToEnd()
          mockRun.signal = signal
          mockRun.plays = []
          let stopped: Promise<unknown> | undefined
          const stop = () => {
            stopped = Promise.all(
              [...mockRun.open].map(({ pid }) => endGroup(pid!)),
            )
          }
          signal.addEventListener("abort", stop, { once: true })
          process.env.HOME_OPS_KNOWN_HOSTS = knownHosts
          mockRun.vars = {
            ansible_user: servers.user,
            ...(waitSeconds && { connection_wait_seconds: waitSeconds }),
          }
          const failure = await deploy({} as never).then(
            () => "",
            (error: Error) => error.message,
          )
          // The servers go once this has ended, and a play's shell can end before Ansible does.
          await stopped
          const statuses = mockRun.plays.map(({ exitCode }) => exitCode)
          return { failure, output: printed(), statuses }
        }),
      knownHosts,
      printed,
      () => fs.writeFileSync(mark, ""),
      () => {
        const over = path.join(servers.dir, "play-over")
        mockRun.heldBy = over
        return () => fs.writeFileSync(over, "")
      },
    ).finally(() => {
      delete process.env.HOME_OPS_KNOWN_HOSTS
      spy.mockRestore()
    })
  })

;(sshdAvailable ? needsAnsible(describe) : describe.skip)(
  "the deploy's sign-in to the CI machine",
  () => {
    it(
      "goes on when the machine presents the trusted key, and copies files over the same ssh",
      () =>
        withCiMachine(
          async (server, trust, run) => {
            trust(server.host.hostKey)

            const { failure, output } = await run()

            expect(failure).toBe("")
            expect(output).toContain("Gather facts")
            // Ansible warns when it tries another program first. sftp and scp cannot keep ssh's words.
            expect(output).not.toMatch(/sftp|scp/)
            expect(server.signIns()).toBe(1)
          },
          (mark) => [
            { "ansible.builtin.copy": { content: "", dest: `${mark}-copied` } },
          ],
        ),
      60_000,
    )

    const refused = "The deploy stopped with status 2."
    it.each([
      {
        what: "another key",
        rebuild: "ed25519" as const,
        trusted: (saved: string) => saved,
        named: (presented: string) =>
          ` ${execFileSync("ssh-keygen", ["-lf", "-"], { input: presented, encoding: "utf8" }).split(" ")[1]}`,
      },
      {
        what: "a key of another type",
        rebuild: "ecdsa" as const,
        trusted: (saved: string) => saved,
        // ssh is never shown the key.
        named: () => "",
      },
      {
        what: "a key nobody trusted yet",
        rebuild: "ed25519" as const,
        trusted: () => undefined,
        // ssh names the key it was shown only when it has another one to compare.
        named: () => "",
      },
      {
        what: "a key nobody trusted yet and ssh is slow to end",
        rebuild: "ed25519" as const,
        trusted: () => undefined,
        named: () => "",
        slowSsh: true,
      },
    ])(
      "stops at the first connection and says the key was refused when the machine presents $what",
      ({ rebuild, trusted, named, slowSsh }) =>
        withCiMachine(async (server, trust, run, knownHosts) => {
          trust(trusted(server.host.hostKey))
          await server.rebuild(rebuild)
          const started = Date.now()

          // A refusal taken for an outage would be tried again until the wait is over.
          const { failure, output } = await run(
            slowSsh ? 1 : undefined,
            slowSsh,
          )

          expect(Date.now() - started).toBeLessThan(30_000)
          expect(failure).toContain(refused)
          expect(output.replace(" : ", ": ")).toContain(
            `ssh refused the CI machine's host key${named(server.host.hostKey)}: ${knownHosts} trusts another one, or none, for ${network.address}. Nothing was sent to it.`,
          )
          expect(output).not.toContain("did not answer")
          expect(server.signIns()).toBe(0)
          // Not the test's own look at the port, which sends nothing.
          expect(
            server
              .log()
              .match(
                /^(Connection closed|Unable to negotiate).*\[preauth\]$/gm,
              ),
          ).toHaveLength(1)
        }),
      60_000,
    )

    // The machine lets the play in, and the connection is lost before the next step.
    const twoSteps = (
      goAhead: string,
      again: "raw" | "ping" | "setup" = "raw",
    ) => [
      { "ansible.builtin.raw": "echo signed-in" },
      {
        name: "Wait for the test",
        "ansible.builtin.wait_for": { path: goAhead, sleep: 1, timeout: 30 },
        delegate_to: "localhost",
        connection: "local",
      },
      {
        [`ansible.builtin.${again}`]:
          again === "raw" ? "echo signed-in-again" : {},
      },
    ]
    const loseTheConnection = () => closeConnections(mockRun.controlFolder)

    // Intent: the refused connection decides. What the machine does a moment later does not, or the
    // deploy would run again against a machine that showed another key.
    it.each([
      { type: "ed25519", step: "raw", then: "stays there" },
      { type: "ecdsa", step: "raw", then: "stays there" },
      // These send a module over the connection, as every step of the deploy does.
      { type: "ed25519", step: "setup", then: "falls silent" },
      { type: "ed25519", step: "setup", then: "shows the trusted key again" },
      { type: "ed25519", step: "ping", then: "falls silent" },
      { type: "ed25519", step: "ping", then: "shows the trusted key again" },
    ] as const)(
      "stops when the machine presents another key, of type $type, to a $step step once it has let the deploy in, and then $then",
      ({ type, step, then }) =>
        withCiMachine(
          async (server, trust, run, _, printed, goAhead, hold) => {
            trust(server.host.hostKey)
            const goOn = hold()
            const running = run(undefined, step !== "raw")
            await running.until(() => printed().includes("Wait for the test"))
            const putBack = await server.rebuild(type)
            loseTheConnection()
            goAhead()
            await running.until(() => printed().includes("UNREACHABLE!"))
            if (then === "falls silent") await server.stop()
            if (then === "shows the trusted key again") await putBack()
            goOn()

            const { failure, output, statuses } = await running

            // The status that makes the deploy try again when no key was refused.
            expect(statuses).toEqual([4])
            expect(failure).toContain(
              `ssh refused the CI machine's host key when it connected to ${network.address} again.`,
            )
            expect(output).toMatch(
              /Host key verification failed|no matching host key type found/,
            )
            expect(output.match(/^PLAY \[/gm)).toHaveLength(1)
            expect(server.signIns()).toBe(1)
          },
          (goAhead) => twoSteps(goAhead, step),
        ),
      120_000,
    )

    it.each(["raw", "ping"] as const)(
      "tries again when the machine goes away before a %s step once it has let the deploy in",
      (step) =>
        withCiMachine(
          async (server, trust, run, _, printed, goAhead) => {
            trust(server.host.hostKey)
            const running = run(undefined, step !== "raw")
            await running.until(() => printed().includes("Wait for the test"))
            await server.stop()
            loseTheConnection()
            goAhead()
            await running.until(() => printed().includes("UNREACHABLE!"))
            await server.start()

            const { failure, output, statuses } = await running

            expect(failure).toBe("")
            expect(statuses).toEqual([4, 0])
            expect(output.match(/^PLAY \[/gm)).toHaveLength(2)
            expect(server.signIns()).toBe(2)
          },
          (goAhead) => twoSteps(goAhead, step),
        ),
      120_000,
    )

    it("leaves no play behind when a test gives up after the play's shell has ended", async () => {
      await expect(
        withCiMachine(
          async (server, trust, run, _, printed) => {
            trust(server.host.hostKey)
            const running = run()
            await running.until(() => printed().includes("Wait for the test"))
            const [shell] = mockRun.plays
            shell!.kill("SIGKILL")
            await running.until(() => shell!.signalCode !== null)
            throw new Error("The test gives up")
          },
          (goAhead) => twoSteps(goAhead),
        ),
      ).rejects.toThrow("The test gives up")

      const [{ pid }] = mockRun.plays as [ChildProcess]
      expect(() => process.kill(-pid!, 0)).toThrow("ESRCH")
    }, 60_000)

    it(
      "waits through an outage",
      () =>
        withCiMachine(async (server, trust, run) => {
          trust(server.host.hostKey)
          await server.stop()
          const running = run()
          await new Promise((resolve) => setTimeout(resolve, 8_000))
          expect(server.signIns()).toBe(0)
          await server.start()

          expect((await running).failure).toBe("")
          expect(server.signIns()).toBe(1)
        }),
      60_000,
    )

    it(
      "says the machine did not answer once the wait is over",
      () =>
        withCiMachine(async (server, trust, run) => {
          trust(server.host.hostKey)
          await server.stop()

          const { failure, output } = await run(8)

          expect(failure).toContain(refused)
          expect(output).toContain(
            "did not answer over SSH within 8 seconds. Nothing was changed.",
          )
          expect(output).not.toContain("refused the CI machine's host key")
        }),
      60_000,
    )
  },
)
