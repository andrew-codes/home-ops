import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  firstmateKeyLine,
  jobLogin,
  parseSshPublicKeyFields,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { requireValue } from "./config"
import {
  earlierKnownHostsFile,
  knownHostsFileFor,
  rememberHostKey,
  trustArgs,
} from "./host-trust"

type Host = {
  ip: string
  username: string
  /** How Ansible reaches the Mac over SSH, and who the admin user is. */
  hostVars: Record<string, any>
  /** The operator keys, for runPlaybook's secret variables. */
  secretVars: Record<string, ReadonlyArray<string>>
}

// macOS account names: what the account's home folder and the sudoers line use.
// Nothing else reaches a command line or a file name.
const accountName = /^[a-z_][a-z0-9_-]{0,30}$/

const assertAccountName = (value: string, label: string): string => {
  if (!accountName.test(value)) {
    throw new Error(
      `${label} must be a lowercase macOS account name (letters, digits, - and _).`,
    )
  }
  return value
}

const assertIpv4 = (value: string): string => {
  const parts = value.split(".")
  const valid =
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  if (!valid) {
    throw new Error("The Mac's address must be an IPv4 address.")
  }
  return value
}

/** Keys kept in the repository for this Mac alone. */
const macOnlyKeysFile = path.join(
  __dirname,
  "..",
  "authorized-keys",
  "firstmate.pub",
)

/**
 * The keys the Mac's authorized_keys holds: a file of public keys, else the list firstmate-vm
 * already uses, then the keys of macOnlyKeysFile after them. The Mac-only key goes last so the
 * deploy's sign-in tries every key already allowed first; a key the list repeats stays once.
 */
const readKeys = async (
  configurationApi: ConfigurationApi<Configuration>,
  keysFile: string | undefined,
) =>
  parseSshPublicKeyFields([
    keysFile
      ? { field: keysFile, value: await readFile(keysFile, "utf8") }
      : {
          field: "firstmate-vm/public",
          value: await requireValue(
            configurationApi,
            "firstmate-vm/public",
            undefined,
          ),
        },
    { field: macOnlyKeysFile, value: await readFile(macOnlyKeysFile, "utf8") },
  ])

/**
 * Full deploy can carry over or remember the Mac's server key and use a configured proxy.
 * A scoped deploy requires the existing per-address key and a direct connection.
 * Login keys are tried separately so the connection uses a key the Mac accepts. They are the
 * operator keys, except in a reviewed job, whose agent holds one key of its own.
 */
const connectHost = async <T>(
  {
    ip,
    port,
    username,
    keys,
    loginKeys = keys,
    restrictedKeys = [],
    knownHostsFile,
    earlierKnownHostsFile,
    legacyKnownHostsFile,
    knownHostOnly = false,
  }: {
    ip: string
    port: number
    username: string
    keys: ReadonlyArray<string>
    loginKeys?: ReadonlyArray<string>
    /**
     * authorized_keys lines the Mac keeps that this computer never signs in with. "held" keeps
     * firstmate's line as the Mac has it, for a run that reads nothing from 1Password.
     */
    restrictedKeys?: ReadonlyArray<string> | "held"
    knownHostsFile: string
    earlierKnownHostsFile: string
    legacyKnownHostsFile?: string
    knownHostOnly?: boolean
  },
  use: (host: Host) => Promise<T>,
): Promise<T> => {
  const destination = `${username}@${ip}`
  if (!knownHostOnly) {
    await rememberHostKey(
      destination,
      ip,
      port,
      knownHostsFile,
      earlierKnownHostsFile,
      legacyKnownHostsFile,
    )
  }
  const hostKeyArgs = trustArgs(ip, port, knownHostsFile)

  return withSshPublicKeyIdentities(
    loginKeys,
    "publickey",
    async (select) => {
      const identity = await select((args) => probeSshLogin(destination, args))
      if (!identity.found) {
        if (knownHostOnly) {
          throw new Error(
            `SSH to the Mac mini failed. The scoped deploy requires an already verified server key in ${knownHostsFile} and does not change SSH trust.`,
          )
        }
        throw new Error(
          `SSH to ${destination} rejects every key in the operator list, the Mac does not answer, or its host key is not the one ${knownHostsFile} holds. Check that Remote Login is on and that one of the keys is in the account's authorized_keys; after a wipe, remove that file and the Mac's record in ${earlierKnownHostsFile} (README, "By-hand first steps, and after a wipe").`,
        )
      }
      const host: Host = {
        ip,
        username,
        secretVars: {},
        hostVars: {
          ansible_user: username,
          ansible_connection: "ssh",
          ...identity.ansibleVars,
          ansible_port: port,
          admin_username: username,
        },
      }
      host.secretVars.admin_ssh_public_keys = [
        ...keys,
        ...(restrictedKeys === "held"
          ? await heldFirstmateLines(host)
          : restrictedKeys),
      ]
      return use(host)
    },
    { destination, hostKeyArgs, direct: knownHostOnly },
  )
}

/**
 * The deploy-side connection to the Mac: its address and admin account, and the operator keys,
 * from the target's options or 1Password, over port 22. The password is not read here. A reviewed
 * job logs in with its own key and only to the host key it was given, and learns none.
 */
const withHost = async <T>(
  configurationApi: ConfigurationApi<Configuration>,
  options: Record<string, unknown> | undefined,
  use: (host: Host) => Promise<T>,
  { knownHostOnly = false }: { knownHostOnly?: boolean } = {},
): Promise<T> => {
  const ip = assertIpv4(
    await requireValue(
      configurationApi,
      "mac-mini/ip",
      options?.host as string | undefined,
    ),
  )
  const username = assertAccountName(
    await requireValue(
      configurationApi,
      "mac-mini/username",
      options?.user as string | undefined,
    ),
    "The Mac's admin account",
  )
  const keysFile = options?.sshPublicKeysFile as string | undefined
  const job = jobLogin()
  // A scoped deploy writes no authorized_keys and a job signs in with its own key, so a job's part
  // deploy reads no operator key and waits on none of their fields.
  const unkeyed = knownHostOnly && job !== undefined
  const keys = unkeyed ? [] : await readKeys(configurationApi, keysFile)
  // The play writes authorized_keys exactly, so a list without this line removes the key. A run
  // given a keys file may have no way into 1Password, so it takes the line from the Mac instead.
  let restrictedKeys: ReadonlyArray<string> | "held" = unkeyed ? [] : "held"
  if (!keysFile && !unkeyed) {
    const firstmate = await firstmateKeyLine(
      configurationApi.get as (name: string) => Promise<string>,
      "mac-mini",
    )
    restrictedKeys = firstmate === undefined ? [] : [firstmate]
  }
  return connectHost(
    {
      ip,
      port: 22,
      username,
      keys,
      loginKeys: job?.keys,
      restrictedKeys,
      knownHostsFile: job?.knownHostsFile ?? knownHostsFileFor(ip),
      earlierKnownHostsFile: earlierKnownHostsFile(),
      knownHostOnly: knownHostOnly || job !== undefined,
    },
    use,
  )
}

const connectionArgs = (host: Host): string[] => [
  ...String(host.hostVars.ansible_ssh_common_args ?? "")
    .split(/\s+/)
    .filter((part) => part !== ""),
  "-p",
  String(host.hostVars.ansible_port ?? 22),
  "-o",
  "BatchMode=yes",
  `${host.username}@${host.ip}`,
]

/** firstmate's line as this deploy wrote it: limited, one ed25519 key, marked for this Mac. */
const firstmateLine =
  /^restrict,from="[0-9.]+" ssh-ed25519 [A-Za-z0-9+/=]+ home-ops-firstmate:mac-mini$/

/** Fails when the file is there and unread, so a key is never dropped for want of a reading. */
const heldFirstmateLines = (
  host: Host,
  sshCommand = "ssh",
): Promise<string[]> =>
  new Promise((resolve, reject) => {
    execFile(
      sshCommand,
      [
        ...connectionArgs(host),
        "[ ! -e .ssh/authorized_keys ] || cat .ssh/authorized_keys",
      ],
      // env is named so that the PATH in force here finds ssh.
      { encoding: "utf8", env: process.env, timeout: 60_000 },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              "The Mac's authorized_keys cannot be read, so the deploy stops rather than drop firstmate's key.",
            ),
          )
          return
        }
        resolve(stdout.split("\n").filter((line) => firstmateLine.test(line)))
      },
    )
  })

/**
 * Whether the Mac is on the tailnet already, read over the deploy's own connection: `tailscale status
 * --json` as the admin user, with the connection's ssh options. The auth key is read only when this
 * says no, so a Mac that is joined never has its key read. A status that cannot be read (the daemon is
 * not installed yet, or the Mac is not on the tailnet) reads as not joined; the play then needs the key.
 */
const tailnetJoined = (host: Host, sshCommand = "ssh"): Promise<boolean> =>
  new Promise((resolve, reject) => {
    execFile(
      sshCommand,
      [...connectionArgs(host), "/opt/homebrew/bin/tailscale status --json"],
      { encoding: "utf8", timeout: 60_000 },
      (error, stdout) => {
        if (error) {
          resolve(false)
          return
        }
        try {
          resolve(JSON.parse(stdout).BackendState === "Running")
        } catch {
          reject(
            new Error(
              "The Mac's Tailscale status is not readable JSON, so the deploy stops.",
            ),
          )
        }
      },
    )
  })

/** `--devtools=false` on the Nx target skips devtools (the long step). */
const devtoolsGate = (
  options?: Record<string, unknown>,
): Record<string, boolean> => {
  const value = String(options?.devtools)
  if (value === "true") return { devtools_enabled: true }
  if (value === "false") return { devtools_enabled: false }
  return {}
}

/** `--xcodeXip=<path>`: the Xcode archive on the Mac, which a deploy opens only while the Mac lacks that Xcode. */
const xcodeArchive = (
  options?: Record<string, unknown>,
): Record<string, string> => {
  const file = options?.xcodeXip
  if (file === undefined) return {}
  if (typeof file !== "string" || !/^\/[A-Za-z0-9._/-]+\.xip$/.test(file)) {
    throw new Error(
      "xcodeXip must be the full path on the Mac of an .xip file, with only letters, digits, - . _ and / in it.",
    )
  }
  return { xcode_xip: file }
}

export {
  assertAccountName,
  assertIpv4,
  connectHost,
  devtoolsGate,
  readKeys,
  tailnetJoined,
  withHost,
  xcodeArchive,
}
export type { Host }
