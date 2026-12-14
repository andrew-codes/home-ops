import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Builds the ssh options for logging in to the firstmate guest: offer only the
 * operator key cloud-init authorizes for the admin user (`firstmate-vm/public`). IdentitiesOnly
 * plus the public key as IdentityFile makes ssh offer just the matching key of the SSH
 * agent (1Password's holds it), so it never exhausts MaxAuthTries on other keys and the
 * private key is never read or exported. The public key goes in a private temp file
 * that is removed when `use` finishes. Same approach as apps/pve.
 */
const withOperatorIdentity = async <T>(
  sshPublicKey: string,
  use: (sshCommonArgs: string) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "firstmate-vm-operator-key-"))
  const keyPath = join(directory, "operator.pub")
  try {
    await writeFile(keyPath, `${sshPublicKey.trim()}\n`, { mode: 0o600 })
    return await use(
      `-o PreferredAuthentications=publickey -o IdentitiesOnly=yes -o IdentityFile=${keyPath}`,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export { withOperatorIdentity }
