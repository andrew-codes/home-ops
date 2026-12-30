import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { readCrewSigningKey } from "../crew-signing-secret"
import { runPlaybook } from "../playbook"
import { tailnetJoined } from "../host"

jest.mock("../playbook", () => ({ runPlaybook: jest.fn() }))
jest.mock("../host", () => ({
  tailnetJoined: jest.fn().mockResolvedValue(true),
  devtoolsGate: () => ({}),
  withHost: async (_api: unknown, _options: unknown, use: any) =>
    use({
      ip: "192.0.2.10",
      hostVars: { admin_username: "admin" },
      secretVars: {},
    }),
}))

const originalVault = process.env.OP_VAULT

beforeEach(() => {
  process.env.OP_VAULT = "home-ops"
  jest.mocked(runPlaybook).mockClear()
  jest.mocked(tailnetJoined).mockResolvedValue(true)
})

afterAll(() => {
  if (originalVault === undefined) delete process.env.OP_VAULT
  else process.env.OP_VAULT = originalVault
})

// Intent: the dedicated 1Password item is optional, but an inaccessible vault must stop the deploy.
it("distinguishes an absent signing item or field from a 1Password failure", async () => {
  const get = jest.fn()
  const api = { get } as any
  get.mockResolvedValueOnce(" private key ")
  await expect(readCrewSigningKey(api)).resolves.toBe("private key")
  expect(get).toHaveBeenCalledWith("mac-mini-crew-signing/private-key")
  get.mockRejectedValueOnce(new Error('"private-key" isn\'t a field'))
  await expect(readCrewSigningKey(api)).resolves.toBe("")
  get.mockRejectedValueOnce(
    new Error(
      '[ERROR] "mac-mini-crew-signing" isn\'t an item in the "home-ops" vault.',
    ),
  )
  await expect(readCrewSigningKey(api)).resolves.toBe("")
  get.mockRejectedValueOnce(
    new Error('[ERROR] "other-item" isn\'t an item in the "home-ops" vault.'),
  )
  await expect(readCrewSigningKey(api)).rejects.toThrow("could not be read")
  get.mockRejectedValueOnce(new Error("not signed in"))
  await expect(readCrewSigningKey(api)).rejects.toThrow("could not be read")
  get.mockResolvedValueOnce(undefined)
  await expect(readCrewSigningKey(api)).rejects.toThrow("could not be read")
})

// Intent: the signing part must reject an alternate vault before reading or deploying.
it("stops the signing part before the playbook for an alternate vault", async () => {
  const { default: deployPart } = await import("../deploy-part")
  const get = jest.fn().mockResolvedValue("a different signing key")
  process.env.OP_VAULT = "another-vault"
  await expect(
    deployPart({ get } as any, undefined, { part: "crew-signing" }),
  ).rejects.toThrow("home-ops")
  expect(get).not.toHaveBeenCalled()
  expect(runPlaybook).not.toHaveBeenCalled()
})

// Intent: the signing item remains optional in the intended vault.
it("runs the signing part without a key when the item is absent", async () => {
  const { default: deployPart } = await import("../deploy-part")
  const get = jest
    .fn()
    .mockRejectedValue(
      new Error(
        '[ERROR] "mac-mini-crew-signing" isn\'t an item in the "home-ops" vault.',
      ),
    )
  await deployPart({ get } as any, undefined, { part: "crew-signing" })
  expect(runPlaybook).toHaveBeenCalledTimes(1)
  expect(jest.mocked(runPlaybook).mock.calls[0][3]).toEqual({})
})

// Intent: the signing-vault boundary must not change the other parts.
it("retains an alternate vault for a non-signing part", async () => {
  const { default: deployPart } = await import("../deploy-part")
  process.env.OP_VAULT = "another-vault"
  await deployPart({ get: jest.fn() } as any, undefined, { part: "op" })
  expect(process.env.OP_VAULT).toBe("another-vault")
  expect(runPlaybook).toHaveBeenCalledTimes(1)
})

// Intent: the dedicated private key reaches the signing part only through the secret pipe.
it("passes the optional signing key as a secret, not a plain variable", async () => {
  const { default: deployPart } = await import("../deploy-part")
  const privateKey = "fixture signing key"
  await deployPart(
    { get: jest.fn().mockResolvedValue(privateKey) } as any,
    undefined,
    { part: "crew-signing" },
  )
  const [, , variables, secrets] = jest.mocked(runPlaybook).mock.calls[0]
  expect(variables).toEqual({
    admin_username: "admin",
    mac_mini_part: "crew-signing",
  })
  expect(secrets).toEqual({ crew_signing_key: privateKey })
})

// Intent: the ordinary Mac mini deploy must not depend on the optional crew signing field.
it("does not read the signing key during the ordinary deploy", async () => {
  const { default: deploy } = await import("../deploy")
  const api = {
    get: jest.fn().mockRejectedValue(new Error("not signed in")),
  } as any
  await deploy(api, {}, undefined)
  expect(api.get).not.toHaveBeenCalled()
  expect(runPlaybook).toHaveBeenCalledTimes(1)
})

// Intent: the narrow signing part must never load the update or restart tasks.
needsAnsible(it)("loads only the signing part's tasks", () => {
  const play = path.join(__dirname, "../../src/deployment/part.yml")
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      "--list-tasks",
      "-e",
      '{"mac_mini_part":"crew-signing"}',
      play,
    ],
    { encoding: "utf8" },
  )
  expect(result.status).toBe(0)
  const names = result.stdout.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^(?!play #)(.+?)\s+TAGS:/)
    return match ? [match[1]] : []
  })
  expect(names).toEqual([
    "Restore the Infinitary crew signing key",
    "Report that the optional crew signing key is missing",
    "Note in the job's receipt whether crew signing changed",
    "Verify the Infinitary crew signing key",
  ])
  const verify = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      "--list-tasks",
      "-e",
      '{"mac_mini_part":"crew-signing-verify"}',
      play,
    ],
    { encoding: "utf8" },
  )
  expect(verify.status).toBe(0)
  const verifyNames = verify.stdout.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^(?!play #)(.+?)\s+TAGS:/)
    return match ? [match[1]] : []
  })
  expect(verifyNames).toEqual(["Verify the Infinitary crew signing key"])
})
