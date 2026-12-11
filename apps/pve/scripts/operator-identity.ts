import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Builds the ssh options for logging in to pve-next as root: offer only the operator
 * key the playbook authorizes (IdentitiesOnly plus the public key as IdentityFile, so
 * ssh offers just the matching agent key and never exhausts MaxAuthTries), with the
 * password as the fallback for the first run. The public key goes in a private temp
 * file that is removed when `use` finishes.
 */
const withOperatorIdentity = async <T>(
  sshPublicKey: string,
  use: (sshCommonArgs: string) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), "pve-operator-key-"))
  const keyPath = join(directory, "operator.pub")
  try {
    await writeFile(keyPath, `${sshPublicKey.trim()}\n`, { mode: 0o600 })
    return await use(
      `-o PreferredAuthentications=publickey,password -o IdentitiesOnly=yes -o IdentityFile=${keyPath}`,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export { withOperatorIdentity }
