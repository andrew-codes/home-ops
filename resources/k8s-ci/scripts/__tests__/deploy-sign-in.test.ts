import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type { SshServers } from "@ha/ssh-public-keys/test-support/ssh-servers"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import deploy from "../deploy"
import { network } from "../vm"

// Intent (HOO-1055): "When the CI machine's SSH host key is not the trusted one, resource-k8s-ci
// deploy stops at once and says the host key was refused, while it still waits through a short SSH
// outage."
//
// This runs the deploy itself against a real sshd. Its play is the real one up to the first step on
// the machine, which here only says that the sign-in worked.

const mockRun = { deploymentDir: "", vars: {}, output: "" }
jest.mock("../paths", () => ({
  get deploymentDir() {
    return mockRun.deploymentDir
  },
  kubeconfigPath: "/dev/null",
}))
jest.mock("@ha/ansible", () => {
  const { buildPlaybookCommand } = jest.requireActual("@ha/ansible")
  return {
    buildPlaybookCommand: (
      playbook: string,
      hosts: string[],
      vars: Record<string, unknown>,
    ) =>
      `{ ${buildPlaybookCommand(playbook, hosts, { ...vars, ...mockRun.vars })} } >> '${mockRun.output}' 2>&1`,
  }
})
jest.mock("@ha/logger", () => ({ logger: { warn: jest.fn() } }))

const source = path.join(__dirname, "../../src")

const withCiMachine = (
  body: (
    server: Awaited<ReturnType<SshServers["serve"]>>,
    trust: (hostKey?: string) => void,
    run: (waitSeconds?: number) => Promise<{ failure: string; output: string }>,
    knownHosts: string,
  ) => Promise<void>,
) =>
  withSshServers(async (servers) => {
    fs.cpSync(source, path.join(servers.dir, "src"), { recursive: true })
    mockRun.deploymentDir = path.join(servers.dir, "src/deployment")
    const playbook = path.join(mockRun.deploymentDir, "deploy.yml")
    const [play] = parse(fs.readFileSync(playbook, "utf8"))
    fs.writeFileSync(
      playbook,
      JSON.stringify([
        { ...play, tasks: [{ "ansible.builtin.raw": "echo signed-in" }] },
      ]),
    )
    const knownHosts = path.join(servers.dir, "known_hosts")
    mockRun.output = path.join(servers.dir, "output")
    await body(
      await servers.serve("k8s-ci", network.address),
      (hostKey) =>
        fs.writeFileSync(
          knownHosts,
          hostKey ? `${network.address} ${hostKey}\n` : "",
        ),
      async (waitSeconds) => {
        mockRun.vars = {
          known_hosts_file: knownHosts,
          ansible_user: servers.user,
          ...(waitSeconds && { connection_wait_seconds: waitSeconds }),
        }
        const failure = await deploy({} as never).then(
          () => "",
          (error: Error) => error.message,
        )
        return { failure, output: fs.readFileSync(mockRun.output, "utf8") }
      },
      knownHosts,
    )
  })

;(sshdAvailable ? needsAnsible(describe) : describe.skip)(
  "the deploy's sign-in to the CI machine",
  () => {
    it(
      "goes on when the machine presents the trusted key",
      () =>
        withCiMachine(async (server, trust, run) => {
          trust(server.host.hostKey)

          const { failure, output } = await run()

          expect(failure).toBe("")
          expect(output).toContain("Gather facts")
          expect(server.signIns()).toBe(1)
        }),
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
    ])(
      "stops at the first connection and says the key was refused when the machine presents $what",
      ({ rebuild, trusted, named }) =>
        withCiMachine(async (server, trust, run, knownHosts) => {
          trust(trusted(server.host.hostKey))
          await server.rebuild(rebuild)
          const started = Date.now()

          const { failure, output } = await run()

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
