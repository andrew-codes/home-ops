import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

const expectedFingerprint = "SHA256:7MDa3tsE+51YHgDiBAerrg8NnAFTRuasQ5ZBSgKDDAc"

const ed25519Key = (record: string): string => {
  const keys = record.split(/\r?\n/).flatMap((line) => {
    const fields = line.trim().split(/\s+/)
    const index =
      fields[0] === "ssh-ed25519" ? 0 : fields[1] === "ssh-ed25519" ? 1 : -1
    return index < 0 ? [] : [fields[index + 1] ?? ""]
  })
  if (keys.length !== 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(keys[0])) {
    throw new Error("The host-key input must contain exactly one ED25519 key.")
  }
  const bytes = Buffer.from(keys[0], "base64")
  if (
    bytes.toString("base64").replace(/=+$/, "") !== keys[0].replace(/=+$/, "")
  ) {
    throw new Error("The ED25519 host-key input is not valid base64.")
  }
  return keys[0]
}

const compareHostKeys = (
  saved: string,
  windows: string,
  fingerprint: string,
): string => {
  const key = ed25519Key(saved)
  if (key !== ed25519Key(windows)) {
    throw new Error(
      "The saved host key and the windows-dev public key do not match.",
    )
  }
  const actual = `SHA256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "")}`
  if (actual !== fingerprint) {
    throw new Error(
      "The saved host key does not match the approved fingerprint.",
    )
  }
  return `windows-dev ssh-ed25519 ${key}`
}

const readRepositoryHostKey = async (
  savedFile: string,
  windowsFile: string,
): Promise<string> =>
  compareHostKeys(
    await readFile(savedFile, "utf8"),
    await readFile(windowsFile, "utf8"),
    expectedFingerprint,
  )

export { compareHostKeys, expectedFingerprint, readRepositoryHostKey }
