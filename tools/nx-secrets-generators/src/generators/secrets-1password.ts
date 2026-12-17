import {
  onePasswordConfiguration,
  toOnePasswordItemAndField,
  toOnePasswordReference,
} from "@ha/configuration-1password"
import { Tree } from "@nx/devkit"
import { execFile as execFileCb } from "node:child_process"
import { env } from "node:process"
import { promisify } from "node:util"

const execFile = promisify(execFileCb)

const isReadable = async (reference: string): Promise<boolean> => {
  try {
    await execFile("op", ["read", "--no-newline", reference])
    return true
  } catch {
    return false
  }
}

// The labels of an item's fields, or undefined when the item does not exist.
// Any other failure is thrown: to take it for a missing item would create a
// second item with the same title, and op then refuses to read either one.
const getFieldLabels = async (
  item: string,
  vault: string,
): Promise<Array<string> | undefined> => {
  try {
    const { stdout } = await execFile("op", [
      "item",
      "get",
      item,
      "--vault",
      vault,
      "--format",
      "json",
    ])
    const { fields = [] }: { fields?: Array<{ label?: string }> } =
      JSON.parse(stdout)
    return fields.flatMap(({ label }) => label ?? [])
  } catch (error) {
    if (error instanceof Error && /isn't an item/.test(error.message)) {
      return undefined
    }
    throw error
  }
}

export async function secrets1passwordGenerator(_tree: Tree, _options: object) {
  const vault = env["OP_VAULT"]
  if (!vault) {
    throw new Error("OP_VAULT environment variable is not set.")
  }

  for (const secretName of onePasswordConfiguration.getNames()) {
    if (await isReadable(toOnePasswordReference(secretName, vault))) {
      console.log(`Skipping ${secretName}: already exists in 1Password.`)
      continue
    }

    const { item, field } = toOnePasswordItemAndField(secretName)
    const labels = await getFieldLabels(item, vault)

    // `op read` fails on a blank field as it does on a missing one, and on a
    // name that two sections of the item hold. Only the item's list of fields
    // tells them apart.
    if (labels?.includes(field)) {
      console.log(
        `Skipping ${secretName}: already exists in 1Password, but op reads no value from it.`,
      )
      continue
    }

    if (labels) {
      await execFile("op", [
        "item",
        "edit",
        item,
        "--vault",
        vault,
        `${field}[text]=`,
      ])
      console.log(
        `Added field '${field}' to existing item '${item}' for ${secretName}.`,
      )
    } else {
      await execFile("op", [
        "item",
        "create",
        "--category",
        "API Credential",
        "--title",
        item,
        "--vault",
        vault,
        `${field}[text]=`,
      ])
      console.log(
        `Created item '${item}' with field '${field}' for ${secretName}.`,
      )
    }
  }
}

export default secrets1passwordGenerator
