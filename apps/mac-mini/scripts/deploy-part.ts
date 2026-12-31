import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "node:path"
import { defaultOnePasswordVault, requireValue } from "./config"
import {
  expectedFingerprint,
  readRepositoryHostKey,
} from "./repository-host-key"
import { withHost, xcodeArchive } from "./host"
import { runPlaybook } from "./playbook"
import { checkCrewSigningKey, readCrewSigningKey } from "./crew-signing-secret"

const parts = [
  "op",
  "crew-tools",
  "crew-signing",
  "crew-signing-verify",
  "unreal-tools",
  "repository",
  "verify-repository",
]

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const part = options?.part
  if (typeof part !== "string" || !parts.includes(part)) {
    throw new Error(`Choose one Mac mini deploy part: ${parts.join(", ")}.`)
  }
  if (process.env.MAC_RUNNER_PASSWORD !== undefined) {
    throw new Error(
      "deploy-part uses no password. Run it without MAC_RUNNER_PASSWORD.",
    )
  }
  if (
    part === "crew-signing" &&
    process.env.OP_VAULT &&
    process.env.OP_VAULT !== defaultOnePasswordVault
  ) {
    throw new Error(
      "The crew-signing part requires the home-ops 1Password vault.",
    )
  }
  const archive = xcodeArchive(options)
  process.env.OP_VAULT ||= defaultOnePasswordVault
  const signingKey =
    part === "crew-signing" ? await readCrewSigningKey(configurationApi) : ""
  if (part === "crew-signing") {
    if (!signingKey) {
      console.log(
        "crew signing was not changed as the 1Password key is missing",
      )
      return
    }
    await checkCrewSigningKey(configurationApi, signingKey)
  }
  let repositoryVars: Record<string, string> = {}
  let repositorySecrets: Record<string, string> = {}
  if (part === "repository" || part === "verify-repository") {
    const user = options?.windowsUser
    if (typeof user !== "string" || !/^[a-z][a-z0-9_-]{0,30}$/.test(user)) {
      throw new Error("The repository part needs a valid windowsUser.")
    }
    const host = await requireValue(
      configurationApi,
      "windows-dev/ip",
      typeof options?.windowsHost === "string"
        ? options.windowsHost
        : undefined,
    )
    const repositoryPath = await requireValue(
      configurationApi,
      "windows-dev/repository-path",
      undefined,
    )
    if (
      !/^git\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.git$/.test(repositoryPath) ||
      repositoryPath.includes("..")
    ) {
      throw new Error(
        "The private repository path is not a valid Git repository path.",
      )
    }
    repositorySecrets = { repository_path: repositoryPath }
    repositoryVars = {
      repository_windows_host: host,
      repository_windows_user: user,
      repository_host_fingerprint: expectedFingerprint,
    }
    if (part === "repository") {
      const savedFile = options?.savedHostKeyFile
      const windowsFile = options?.windowsHostKeyFile
      if (typeof savedFile !== "string" || typeof windowsFile !== "string") {
        throw new Error(
          "The repository part needs savedHostKeyFile and windowsHostKeyFile.",
        )
      }
      const knownHost = await readRepositoryHostKey(savedFile, windowsFile)
      repositorySecrets.repository_known_host = knownHost
    }
  }
  await withHost(
    configurationApi,
    options,
    (host) =>
      runPlaybook(
        path.join(__dirname, "..", "src", "deployment", "part.yml"),
        host.ip,
        {
          ...host.hostVars,
          mac_mini_part: part,
          ...archive,
          ...repositoryVars,
        },
        signingKey
          ? { ...repositorySecrets, crew_signing_key: signingKey }
          : repositorySecrets,
      ),
    { knownHostOnly: true },
  )
}

export default run
