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

// Answers like op 2.34.0. A reference without a section finds a field inside one
// unless the item holds that name more than once. A blank field reads as missing,
// and `op item get` lists it without a value. A dot in an assignment splits off a
// section. Returns the calls that change the vault.
const useVault = (vault: Vault, unreachableItem?: string) => {
  const writes: Array<Array<string>> = []
  const answer = (args: Array<string>): string => {
    const [command, action, target] = args
    if (command === "read") {
      const [, , vaultName, item, label] = args[args.length - 1].split("/")
      if (vaultName !== env["OP_VAULT"]) {
        throw new Error(`"${vaultName}" isn't a vault in this account.`)
      }
      const named = vault[item]?.filter((f) => f.label === label) ?? []
      const outside = named.filter((f) => !f.section)
      const matches = outside.length > 0 ? outside : named
      if (
        item === unreachableItem ||
        matches.length !== 1 ||
        !matches[0].value
      ) {
        throw new Error(
          `could not read secret 'op://${vaultName}/${item}/${label}'`,
        )
      }
      return matches[0].value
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
        fields: vault[target].map(({ section, label, value }) => ({
          ...(section && { section: { label: section } }),
          label,
          ...(value && { value }),
        })),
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
    const writes = useVault({
      k8s: [
        { label: "ip", value: "192.0.2.10" },
        { label: "ssh-host-key", value: "a" },
      ],
    })

    await secrets1passwordGenerator(tree, {})

    expect(writes.filter((args) => args.includes("k8s"))).toEqual([
      ["item", "edit", "k8s", "--vault", "home-ops", "pod-network-cidr[text]="],
    ])
  })

  test("Adds nothing beside a field inside a named section, whether it has a value, is blank or is there twice.", async () => {
    const vault: Vault = {
      k8s: [
        { section: "Network", label: "ip", value: "192.0.2.10" },
        { section: "Network", label: "pod-network-cidr", value: "" },
        { section: "Network", label: "ssh-host-key", value: "a" },
      ],
      tsauthkey: [
        { section: "Old", label: "credential", value: "a" },
        { section: "New", label: "credential", value: "b" },
      ],
    }
    const before = structuredClone(vault)
    useVault(vault)

    await secrets1passwordGenerator(tree, {})

    expect(vault["k8s"]).toEqual(before["k8s"])
    expect(vault["tsauthkey"]).toEqual(before["tsauthkey"])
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
      // A second field of the same name hides the first one from `op read`.
      for (const fields of Object.values(vault)) {
        const labels = fields.map(({ label }) => label)
        expect(labels).toEqual([...new Set(labels)])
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
      [
        "it is blank inside a named section",
        (vault, item, field) => {
          vault[item] = vault[item].map((f) =>
            f.label === field.label
              ? { ...f, section: "Details", value: "" }
              : f,
          )
        },
      ],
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
