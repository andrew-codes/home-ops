import { execFile } from "node:child_process"
import { env } from "node:process"
import {
  onePasswordConfiguration,
  sealedOnePasswordConfiguration,
} from "@ha/configuration-1password"
import { Tree } from "@nx/devkit"
import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { secrets1passwordGenerator } from "../secrets-1password"

jest.mock("node:child_process", () => ({
  execFile: jest.fn(),
}))

const mockedExecFile = execFile as unknown as jest.Mock

type Field = { section?: string; label: string; value: string }
type Vault = Record<string, Array<Field>>

// Answers like op 2.34.0: a blank field reads as missing, `op item get` lists
// it without a value, and a dot in an assignment splits off a section.
// Returns the calls that change the vault.
const useVault = (vault: Vault, unreachableItem?: string) => {
  const writes: Array<Array<string>> = []
  const answer = (args: Array<string>): string => {
    const [command, action, target] = args
    if (command === "read") {
      const [, , vaultName, item, label] = args[args.length - 1].split("/")
      if (vaultName !== env["OP_VAULT"]) {
        throw new Error(`"${vaultName}" isn't a vault in this account.`)
      }
      const value = vault[item]?.find(
        (f) => !f.section && f.label === label,
      )?.value
      if (item === unreachableItem || !value) {
        throw new Error(`could not read secret 'op://${vaultName}/${item}'`)
      }
      return value
    }
    const vaultName = args[args.indexOf("--vault") + 1]
    if (action === "get") {
      if (target === unreachableItem) {
        throw new Error("connection reset by peer")
      }
      if (!vault[target]) {
        throw new Error(
          `[ERROR] "${target}" isn't an item in the "${vaultName}" vault. Specify the item with its UUID, name, or domain.`,
        )
      }
      return JSON.stringify({
        title: target,
        fields: vault[target].map(({ label, value }) =>
          value ? { label, value } : { label },
        ),
      })
    }
    writes.push(args)
    const item =
      action === "create" ? args[args.indexOf("--title") + 1] : target
    const [, section, label, value] =
      /^(?:([^.]+)\.)?(.+)\[text\]=(.*)$/.exec(args[args.length - 1]) ?? []
    vault[item] = (vault[item] ?? [])
      .filter((f) => f.section !== section || f.label !== label)
      .concat({ section, label, value })
    return ""
  }
  mockedExecFile.mockImplementation((_file, args, callback) => {
    try {
      callback(null, { stdout: answer(args), stderr: "" })
    } catch (error) {
      callback(error)
    }
  })
  return writes
}

const fillBlankFields = (vault: Vault) => {
  for (const field of Object.values(vault).flat()) {
    field.value ||= "filled in"
  }
}

describe("secrets-1password generator", () => {
  let tree: Tree

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace()
    env["OP_VAULT"] = "home-ops"
    mockedExecFile.mockReset()
    jest.spyOn(console, "log").mockImplementation()
  })

  afterEach(() => {
    delete env["OP_VAULT"]
    jest.restoreAllMocks()
  })

  test("Throws when OP_VAULT is not set.", async () => {
    delete env["OP_VAULT"]
    await expect(secrets1passwordGenerator(tree, {})).rejects.toThrow(
      "OP_VAULT environment variable is not set.",
    )
  })

  test("Skips secrets that already have a value in 1Password.", async () => {
    const writes = useVault({
      tsauthkey: [{ label: "credential", value: "a" }],
    })

    await secrets1passwordGenerator(tree, {})

    expect(writes.filter((args) => args.includes("tsauthkey"))).toEqual([])
  })

  test("Creates a new item and field when neither exists in 1Password.", async () => {
    const vault: Vault = {}
    useVault(vault)

    await secrets1passwordGenerator(tree, {})

    expect(vault["dev-ssh-key"]).toContainEqual({ label: "public", value: "" })
  })

  test("Adds a field to an existing item when the item exists but field does not.", async () => {
    const writes = useVault({ k8s: [{ label: "ip", value: "192.0.2.10" }] })

    await secrets1passwordGenerator(tree, {})

    expect(writes.filter((args) => args.includes("k8s"))).toEqual([
      ["item", "edit", "k8s", "--vault", "home-ops", "pod-network-cidr[text]="],
    ])
  })

  test("Creates item with correct title, vault, and field arguments.", async () => {
    const writes = useVault({})

    await secrets1passwordGenerator(tree, {})

    expect(writes).toContainEqual([
      "item",
      "create",
      "--category",
      "API Credential",
      "--title",
      "k8s",
      "--vault",
      "home-ops",
      "ip[text]=",
    ])
  })

  test("Correctly maps a single-segment secret name to item and credential field.", async () => {
    const writes = useVault({})

    await secrets1passwordGenerator(tree, {})

    expect(writes).toContainEqual([
      "item",
      "create",
      "--category",
      "API Credential",
      "--title",
      "tsauthkey",
      "--vault",
      "home-ops",
      "credential[text]=",
    ])
  })

  // Guards against two bugs: the seal generator stopped on fields this generator
  // had not created, and every run wrote each blank field to the vault again.
  describe("creates every field the seal generator reads, keeps what is there and writes nothing the second time", () => {
    const readEverySealedField = async () => {
      for (const name of sealedOnePasswordConfiguration.getNames()) {
        await sealedOnePasswordConfiguration.get(name)
      }
    }

    const expectCompleteAndStable = async (vault: Vault) => {
      const before = structuredClone(vault)
      useVault(vault)
      await secrets1passwordGenerator(tree, {})
      for (const [item, fields] of Object.entries(before)) {
        expect(vault[item]).toEqual(expect.arrayContaining(fields))
      }

      const writes = useVault(vault)
      await secrets1passwordGenerator(tree, {})
      fillBlankFields(vault)
      await secrets1passwordGenerator(tree, {})
      expect(writes).toEqual([])

      await readEverySealedField()
    }

    test("From an empty vault.", async () => {
      await expectCompleteAndStable({})
    })

    test.each<[string, (vault: Vault, item: string, field: Field) => void]>([
      ["its item is missing", (vault, item) => delete vault[item]],
      [
        "it is missing from its item",
        (vault, item, field) => {
          vault[item] = vault[item].filter(({ label }) => label !== field.label)
        },
      ],
      [
        "it is blank",
        (vault, item, field) => {
          vault[item] = vault[item].map((f) =>
            f.label === field.label ? { ...f, value: "" } : f,
          )
        },
      ],
      ["it has a value", () => undefined],
    ])("For each field in turn, when %s.", async (_state, change) => {
      const complete: Vault = {}
      useVault(complete)
      await secrets1passwordGenerator(tree, {})
      fillBlankFields(complete)

      for (const [item, fields] of Object.entries(complete)) {
        for (const field of fields) {
          const vault = structuredClone(complete)
          change(vault, item, field)
          await expectCompleteAndStable(vault)
        }
      }
    })
  })

  test("Stops without a write when an item cannot be looked up.", async () => {
    const vault: Vault = {}
    useVault(vault)
    await secrets1passwordGenerator(tree, {})
    const writes = useVault(vault, "tunnel-credentials")

    await expect(secrets1passwordGenerator(tree, {})).rejects.toThrow(
      "connection reset by peer",
    )
    expect(writes).toEqual([])
  })
})
