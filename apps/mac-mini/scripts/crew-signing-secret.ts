import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const readCrewSigningKey = async (
  api: ConfigurationApi<Configuration>,
): Promise<string> => {
  try {
    const value: unknown = await api.get("mac-mini-crew-signing/private-key")
    if (typeof value !== "string")
      throw new Error("Invalid signing field value")
    return value.trim()
  } catch (error) {
    if (
      error instanceof Error &&
      (/does not have a field|isn't a field|could not find (the )?field/i.test(
        error.message,
      ) ||
        /"mac-mini-crew-signing" isn't an item/i.test(error.message))
    ) {
      return ""
    }
    throw new Error(
      "The Mac mini crew signing field could not be read from 1Password; signing was not changed.",
    )
  }
}

/** The key type and data of an OpenSSH public key line, without its comment. */
const keyData = (line: unknown): string =>
  typeof line === "string" ? line.trim().split(/\s+/).slice(0, 2).join(" ") : ""

/**
 * Stops unless the key is the private half of the signer saved beside it, which is the one GitHub
 * knows. It runs before the Mac is reached: the installer and the verifier on the Mac accept any
 * readable key, since they trust whatever they are given.
 */
const checkCrewSigningKey = async (
  api: ConfigurationApi<Configuration>,
  privateKey: string,
): Promise<void> => {
  let saved: string
  try {
    saved = keyData(await api.get("mac-mini-crew-signing/public-key"))
  } catch {
    saved = ""
  }
  // ssh-keygen reads a private key from a file only its owner can open.
  const folder = mkdtempSync(path.join(tmpdir(), "crew-signing-"))
  try {
    const file = path.join(folder, "key")
    writeFileSync(file, `${privateKey}\n`, { mode: 0o600 })
    const derived = spawnSync("ssh-keygen", ["-y", "-P", "", "-f", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const found = derived.status === 0 ? keyData(derived.stdout) : ""
    if (!found.startsWith("ssh-ed25519 ") || found !== saved) {
      throw new Error(
        "The 1Password crew signing key is not the private half of its saved ed25519 public key; signing was not changed.",
      )
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export { checkCrewSigningKey, readCrewSigningKey }
