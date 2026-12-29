import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import {
  authorize,
  bucketName,
  call,
  describe,
  ending,
  onlyReads,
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
const lifetimeMs = days * 24 * 60 * 60 * 1000
// Where 1Password's SSH agent listens on a Mac.
const agentSocket =
  "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
// tasks/credentials.yml and vars/cloudsync.yml name the same credential.
const credentialName = "Backblaze B2"
// To create the key, and to delete it again should 1Password not take it.
const parentNeeds = ["writeKeys", "deleteKeys", "listBuckets"]

type Run = (
  command: string,
  args: string[],
  options?: { input?: string; env?: Record<string, string> },
) => { status: number | null; stdout: string; stderr: string }

type Ports = { fetch: typeof fetch; run: Run }

const realPorts: Ports = {
  fetch: (input, init) => fetch(input, init),
  run: (command, args, options) => {
    const result = spawnSync(command, args, {
      input: options?.input,
      env: { ...process.env, ...options?.env },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    }
  },
}

// What a failing command or a parse error says can quote a key, so neither is
// repeated.
const must = (
  run: Run,
  what: string,
  command: string,
  args: string[],
  options?: Parameters<Run>[2],
): string => {
  const result = run(command, args, options)
  if (result.status !== 0) {
    throw new Error(`${what} failed: ${command} exited ${result.status}.`)
  }
  return result.stdout
}

const parsed = (what: string, text: string): any => {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${what} answered with something that is not JSON.`)
  }
}

const mayCreate = (account: Account | undefined): account is Account =>
  parentNeeds.every((c) => account?.capabilities.includes(c))

// What ssh-keygen 9.6 says, and what to tell the person at the terminal.
const signingFailures = [
  [
    "No private key found",
    "It found no such key in 1Password's SSH agent: check that the agent is on and offers that key.",
  ],
  [
    "agent refused operation",
    "The agent refused to sign: approve 1Password's prompt.",
  ],
  ["Couldn't load public key", "The saved field is not a public key."],
] as const

/**
 * Logs in over SSH with Andrew's key alone, after a signing request made
 * 1Password show its approval prompt. Without a signed request ssh never starts.
 */
const approvedSsh = async (
  ports: Ports,
  configurationApi: ConfigurationApi<Configuration>,
  destination: string,
  command: string,
): Promise<string> => {
  let publicKey: string
  try {
    publicKey = await configurationApi.get("andrew-mbp/public-key")
  } catch {
    throw new Error(
      "Nothing changed: save the public key that logs in to the NAS as andrew-mbp/public-key.",
    )
  }
  const env = { SSH_AUTH_SOCK: join(homedir(), agentSocket) }
  const directory = mkdtempSync(join(tmpdir(), "b2-read-key-"))
  try {
    const file = join(directory, "login.pub")
    writeFileSync(file, `${publicKey.trim()}\n`)
    const signed = ports.run(
      "ssh-keygen",
      ["-Y", "sign", "-n", "home-ops", "-f", file],
      { input: "truenas:b2-read-key: log in to the NAS\n", env },
    )
    if (signed.status !== 0) {
      const why =
        signingFailures.find(([said]) => signed.stderr.includes(said))?.[1] ??
        "For a reason this command does not know."
      throw new Error(
        `Nothing changed: the signing request with andrew-mbp/public-key failed: ssh-keygen exited ${signed.status}. ${why}`,
      )
    }
    // IdentitiesOnly still offers every IdentityFile a configuration names, so
    // none is read. Without one, host keys are checked against known_hosts.
    return must(
      ports.run,
      "Reading the NAS's credential",
      "ssh",
      [
        "-F",
        "none",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "IdentityAgent=SSH_AUTH_SOCK",
        "-o",
        "IdentitiesOnly=yes",
        "-i",
        file,
        destination,
        command,
      ],
      { env },
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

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
  let why = "truenas key cannot be read"
  if (id && key) {
    const stored = await authorize(ports.fetch, { id, key })
    if (mayCreate(stored)) return stored
    why = `key ${ending(id)} ${stored ? "may not create keys" : "is refused by Backblaze"}`
  }
  logger.info(`1Password's ${why}, so the NAS's key is read over SSH.`)

  const ip = await configurationApi.get("truenas/ip")
  const username = await configurationApi.get("truenas/username")
  // The NAS answers with the key itself, so it is asked for that credential alone.
  const credentials = parsed(
    "The NAS",
    await approvedSsh(
      ports,
      configurationApi,
      `${username}@${ip}`,
      `midclt call cloudsync.credentials.query '${JSON.stringify([["name", "=", credentialName]])}' '{"select": ["provider"]}'`,
    ),
  ) as any[]
  const nas = credentials[0]?.provider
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
  const op = (what: string, args: string[], input?: string) =>
    must(ports.run, what, "op", ["item", ...args, "--vault", vault], { input })
  const getItem = () =>
    parsed(
      "1Password",
      op(`Reading ${readKeyItem}`, ["get", readKeyItem, "--format", "json"]),
    )

  const exists = (
    parsed(
      "1Password",
      op("Listing the vault", ["list", "--format", "json"]),
    ) as { title: string }[]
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
    const left = (account?.expiresAt ?? 0) - Date.now()
    // A key that ends later than a new one would is not a temporary one.
    if (account && onlyReads(account) && left > 0 && left <= lifetimeMs) {
      logger.info(
        `1Password ${readKeyItem} already holds the working read-only key ${ending(held.id)}; it ends ${new Date(account.expiresAt!).toISOString()}.`,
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
    validDurationInSeconds: lifetimeMs / 1000,
    bucketIds: [buckets[0].bucketId],
  })
  const key: Key = {
    id: made.applicationKeyId,
    key: made.applicationKey,
  }

  try {
    const account = await authorize(ports.fetch, key)
    if (!account || !onlyReads(account)) {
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
    op(
      `Storing the key in ${readKeyItem}`,
      exists ? ["edit", readKeyItem] : ["create", "-"],
      JSON.stringify(item),
    )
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
