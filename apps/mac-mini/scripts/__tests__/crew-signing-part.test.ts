import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readCrewSigningKey } from "../crew-signing-secret"
import { runPlaybook } from "../playbook"
import { tailnetJoined, withHost } from "../host"

jest.mock("../playbook", () => ({ runPlaybook: jest.fn() }))
jest.mock("../host", () => ({
  ...jest.requireActual("../host"),
  tailnetJoined: jest.fn().mockResolvedValue(true),
  devtoolsGate: () => ({}),
  withHost: jest.fn(),
}))

/** A disposable key pair, as the two fields of the 1Password item hold them. */
const keyPair = () => {
  const folder = mkdtempSync(path.join(tmpdir(), "crew-signing-part-"))
  try {
    const file = path.join(folder, "key")
    const made = spawnSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      file,
    ])
    expect(made.status).toBe(0)
    return {
      private: readFileSync(file, "utf8").trim(),
      public: readFileSync(`${file}.pub`, "utf8").trim(),
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** 1Password with these two fields of the signing item; an absent one answers as `op` does. */
const signingItem = (fields: { private?: string; public?: string }) => ({
  get: jest.fn(async (name: string) => {
    const value = name.endsWith("/private-key") ? fields.private : fields.public
    if (value === undefined)
      throw new Error(
        '[ERROR] "mac-mini-crew-signing" isn\'t an item in the "home-ops" vault.',
      )
    return value
  }),
})

const originalVault = process.env.OP_VAULT

beforeEach(() => {
  process.env.OP_VAULT = "home-ops"
  jest.mocked(runPlaybook).mockClear()
  jest
    .mocked(withHost)
    .mockReset()
    .mockImplementation(async (_api, _options, use: any) =>
      use({
        ip: "192.0.2.10",
        hostVars: { admin_username: "admin" },
        secretVars: {},
      }),
    )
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

// Intent: the signing item remains optional, and without a key the Mac is left as it is.
it("never reaches the Mac when the item or its key is absent or empty", async () => {
  const { default: deployPart } = await import("../deploy-part")
  for (const fields of [{}, { private: "" }, { private: "\n" }]) {
    await deployPart(signingItem(fields) as any, undefined, {
      part: "crew-signing",
    })
  }
  expect(withHost).not.toHaveBeenCalled()
  expect(runPlaybook).not.toHaveBeenCalled()
})

// Intent: "A deploy must restore that same key and never make another" - only the registered signer, whose
// public half is saved beside it, reaches the Mac.
it("never reaches the Mac with a malformed key or another signer", async () => {
  const { default: deployPart } = await import("../deploy-part")
  const registered = keyPair()
  const other = keyPair()
  const rejected = {
    "another valid key": {
      private: other.private,
      public: registered.public,
    },
    "text that is no key": {
      private: "not a key",
      public: registered.public,
    },
    "a cut key": {
      private: registered.private.slice(0, 120),
      public: registered.public,
    },
    "no saved public half": { private: registered.private },
  }
  for (const [what, fields] of Object.entries(rejected)) {
    const failure = await deployPart(signingItem(fields) as any, undefined, {
      part: "crew-signing",
    }).then(
      () => "accepted",
      (error: Error) => error.message,
    )
    expect({ what, failure }).toEqual({
      what,
      failure: expect.stringContaining("signing was not changed"),
    })
  }
  expect(withHost).not.toHaveBeenCalled()
  expect(runPlaybook).not.toHaveBeenCalled()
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
  const registered = keyPair()
  // GitHub and 1Password keep a public key with or without its comment.
  const fields = {
    private: registered.private,
    public: `${registered.public} mac-mini-crew-signing`,
  }
  await deployPart(signingItem(fields) as any, undefined, {
    part: "crew-signing",
  })
  const [, , variables, secrets] = jest.mocked(runPlaybook).mock.calls[0]
  expect(variables).toEqual({
    admin_username: "admin",
    mac_mini_part: "crew-signing",
  })
  expect(Object.keys(secrets as object)).toEqual(["crew_signing_key"])
  expect((secrets as any).crew_signing_key === registered.private).toBe(true)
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

const findCrewGit = [
  "Find the Git a crew shell runs",
  "Note in the job's receipt that the crew's Git was not found",
  "Stop when the crew's Git is not where a crew shell takes it from",
  "Run Git as a crew shell does",
]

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
    ...findCrewGit,
    "Restore the Infinitary crew signing key",
    "Note in the job's receipt that Git did not read the checkout condition",
    "Stop when the crew's Git cannot scope the signer by checkout folder",
    "Report that the optional crew signing key is missing",
    "Note in the job's receipt whether crew signing changed",
    ...findCrewGit,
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
  expect(verifyNames).toEqual([
    ...findCrewGit,
    "Verify the Infinitary crew signing key",
  ])
})
