import { createHash } from "node:crypto"

/** A whole ed25519 public key line that no machine holds, the same one each time for a name. */
const standInHostKey = (name: string): string => {
  const type = Buffer.from("ssh-ed25519")
  const data = createHash("sha256").update(name).digest()
  const sized = (part: Buffer) =>
    Buffer.concat([Buffer.from([0, 0, 0, part.length]), part])
  return `${type} ${Buffer.concat([sized(type), sized(data)]).toString("base64")}`
}

export { standInHostKey }
