import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { spawnSync } from "node:child_process"

import {
  authorize,
  bucketName,
  call,
  describe,
  ending,
  isWithin,
  readCapabilities,
  readKeyFields,
  readKeyItem,
  type Account,
  type Key,
} from "./b2"

/**
 * nx run truenas:b2-read-key: creates a Backblaze key that only reads the
 * TrueNAS bucket and ends by itself, and stores it in the 1Password item
 * truenas-b2-verify, where the reviewed job truenas:b2-read reads it. A working
 * key already stored there is kept. The key is never printed or put on a command
 * line.
 */

const keyName = "smith-simms-family-truenas-verify"
const days = 14
// tasks/credentials.yml and vars/cloudsync.yml name the same credential.
const credentialName = "Backblaze B2"
// To create the key, and to delete it again should 1Password not take it.
const parentNeeds = ["writeKeys", "deleteKeys", "listBuckets"]

type Run = (
  command: string,
  args: string[],
  options?: { input?: string },
) => { status: number | null; stdout: string; stderr: string }

type Ports = { fetch: typeof fetch; run: Run }

const realPorts: Ports = {
  fetch: (input, init) => fetch(input, init),
  run: (command, args, options) => {
    const result = spawnSync(command, args, {
      input: options?.input,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.error ? result.error.message : (result.stderr ?? ""),
    }
  },
}

const must = (
  run: Run,
  command: string,
  args: string[],
  input?: string,
): string => {
  const result = run(command, args, { input })
  if (result.status !== 0) {
    // The arguments hold no secret; stdout can, so it is left out.
    throw new Error(
      `${command} ${args.join(" ")} failed: ${result.stderr.trim()}`,
    )
  }
  return result.stdout
}

const mayCreate = (account: Account | undefined): account is Account =>
  parentNeeds.every((c) => account?.capabilities.includes(c))

/**
 * A key that may create the new one: 1Password's truenas key, or else the one
 * the NAS holds, read over SSH and kept in memory.
 */
const parentKey = async (
  ports: Ports,
  configurationApi: ConfigurationApi<Configuration>,
): Promise<Account> => {
  const optional = async (name: "truenas/b2-key-id" | "truenas/b2-key") => {
    try {
      return await configurationApi.get(name)
    } catch {
      return undefined
    }
  }
  const id = await optional("truenas/b2-key-id")
  const key = await optional("truenas/b2-key")
  if (id && key) {
    const stored = await authorize(ports.fetch, { id, key })
    if (mayCreate(stored)) return stored
  }

  const ip = await configurationApi.get("truenas/ip")
  const username = await configurationApi.get("truenas/username")
  const credentials = JSON.parse(
    must(ports.run, "ssh", [
      `${username}@${ip}`,
      "midclt call cloudsync.credentials.query",
    ]),
  ) as any[]
  const nas = credentials.find((c) => c.name === credentialName)?.provider
  if (nas) {
    const account = await authorize(ports.fetch, {
      id: nas.account,
      key: nas.key,
    })
    if (mayCreate(account)) return account
  }
  throw new Error(
    `Nothing changed: neither 1Password's truenas key nor the NAS's may ${parentNeeds.join(", ")}.`,
  )
}

const fieldOf = (item: any, label: string): string | undefined =>
  item.fields?.find((f: any) => f.label === label)?.value

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  ports: Ports = realPorts,
): Promise<void> => {
  const vault = process.env.OP_VAULT
  if (!vault) throw new Error("Set OP_VAULT to the vault of the truenas item.")
  const op = (args: string[], input?: string) =>
    must(ports.run, "op", ["item", ...args, "--vault", vault], input)
  const getItem = () => JSON.parse(op(["get", readKeyItem, "--format", "json"]))

  const exists = (
    JSON.parse(op(["list", "--format", "json"])) as { title: string }[]
  ).some((item) => item.title === readKeyItem)
  const item = exists
    ? getItem()
    : { title: readKeyItem, category: "SECURE_NOTE", fields: [] }

  const held = {
    id: fieldOf(item, readKeyFields.id),
    key: fieldOf(item, readKeyFields.key),
  }
  if (held.id && held.key) {
    const account = await authorize(ports.fetch, held as Key)
    if (account && isWithin(account, readCapabilities)) {
      logger.info(
        `1Password ${readKeyItem} already holds the working read-only key ${ending(held.id)}.`,
      )
      return
    }
  }

  const parent = await parentKey(ports, configurationApi)
  const { buckets } = await call(ports.fetch, parent, "b2_list_buckets", {
    accountId: parent.accountId,
    bucketName,
  })
  if (buckets.length !== 1) throw new Error(`No bucket ${bucketName}`)
  const made = await call(ports.fetch, parent, "b2_create_key", {
    accountId: parent.accountId,
    keyName,
    capabilities: readCapabilities,
    validDurationInSeconds: days * 24 * 60 * 60,
    bucketIds: [buckets[0].bucketId],
  })
  const key: Key = {
    id: made.applicationKeyId,
    key: made.applicationKey,
  }

  try {
    const account = await authorize(ports.fetch, key)
    if (!account || !isWithin(account, readCapabilities)) {
      throw new Error(
        `The key ${ending(key.id)} is not limited as expected: ${describe(account)}`,
      )
    }
    const set = (label: string, value: string, type: string) => {
      const field = item.fields.find((f: any) => f.label === label)
      if (field) field.value = value
      else item.fields.push({ id: label, label, type, value })
    }
    set(readKeyFields.id, key.id, "STRING")
    set(readKeyFields.key, key.key, "CONCEALED")
    // The item goes to `op` on standard input, so no value is an argument.
    if (exists) op(["edit", readKeyItem], JSON.stringify(item))
    else op(["create", "-"], JSON.stringify(item))
    const saved = getItem()
    if (
      fieldOf(saved, readKeyFields.id) !== key.id ||
      fieldOf(saved, readKeyFields.key) !== key.key
    ) {
      throw new Error(`1Password ${readKeyItem} does not hold the new key.`)
    }
  } catch (error) {
    await call(ports.fetch, parent, "b2_delete_key", {
      applicationKeyId: key.id,
    })
    logger.info(`Deleted the key ${ending(key.id)} again.`)
    throw error
  }
  logger.info(
    `Created the read-only key ${ending(key.id)} for ${bucketName}; it ends in ${days} days. It is in the 1Password item ${readKeyItem}.`,
  )
}

export default run
export type { Ports }
