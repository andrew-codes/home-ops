import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import type { MachineHost } from "@ha/ssh-public-keys"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type { SshServers } from "@ha/ssh-public-keys/test-support/ssh-servers"
import { writeFileSync } from "node:fs"
import path from "node:path"
import preDeploy from "../pre-deploy"

// The collections are installed on the computer the deploy runs on, which is not under test.
jest.mock("@ha/ansible", () => ({ ensureCollection: () => "installed" }))

/** What the operator reads, and the error the target ends with. */
const preDeployTo = async ({ address, hostKey }: MachineHost, user: string) => {
  const values: Record<string, string> = {
    "gaming-pc/ip": address,
    "gaming-pc/username": user,
    "gaming-pc/ssh-host-key": hostKey,
    "dev/ssh-key/public": hostKey,
  }
  const printed = jest.spyOn(console, "log").mockImplementation(() => {})
  try {
    const failure = await preDeploy({
      get: async (name: string) => values[name],
    } as unknown as ConfigurationApi<Configuration>).then(
      () => "",
      (error: Error) => error.message,
    )
    return { failure, printed: printed.mock.calls.flat().join("\n") }
  } finally {
    printed.mockRestore()
  }
}

const withGamingPc = (
  body: (
    servers: SshServers,
    server: Awaited<ReturnType<SshServers["serve"]>>,
  ) => Promise<void>,
) =>
  withSshServers(async (servers) => {
    writeFileSync(
      path.join(servers.bin, "ansible"),
      "#!/bin/sh\necho ansible\n",
      {
        mode: 0o755,
      },
    )
    await body(servers, await servers.serve("gaming-pc", "192.0.2.1"))
  })

;(sshdAvailable ? describe : describe.skip)("the checks over SSH", () => {
  it(
    "sign in to the machine with the saved host key",
    () =>
      withGamingPc(async (servers, server) => {
        const { printed } = await preDeployTo(server.host, servers.user)

        // The server is not Windows, so the registry read fails, on it.
        expect(printed).toContain("SSH authenticated")
        expect(server.signIns()).toBe(1)
      }),
    30_000,
  )

  it(
    "sign in to no machine with another key, and name the key that was refused",
    () =>
      withGamingPc(async (servers, server) => {
        const saved = server.host
        await server.rebuild()

        const { printed, failure } = await preDeployTo(saved, servers.user)

        expect(printed).toContain("It did not present its saved SSH host key.")
        expect(printed).toContain("scripts/bin/save-host-key gaming-pc")
        expect(failure).toContain("could not be confirmed")
        expect(server.signIns()).toBe(0)
      }),
    30_000,
  )

  // The machine gives the check no answer and another one answers after it, over a connection the
  // account already had open, on which ssh would look at no key.
  it(
    "send nothing over a connection that was left open",
    () =>
      withGamingPc(async (servers, server) => {
        const saved = server.host
        await server.rebuild()
        servers.leaveConnectionOpen(saved.address)
        servers.silentAtTheCheck(saved.address)

        const { printed } = await preDeployTo(saved, servers.user)

        expect(printed).toContain("Host key verification failed")
        expect(printed).not.toContain("SSH authenticated")
      }),
    30_000,
  )
})
