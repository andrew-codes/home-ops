import {
  parseSshPublicKeys,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"

const operatorKeysField = "proxmox-ssh-key/public"

/**
 * Builds the ssh options for logging in to pve-next as root: offer only the one
 * operator key that logs in, with the password as the fallback for the first run.
 * The 1Password field holds one public key per line and is checked before anything
 * is written to pve-next. Each key is tried on its own connection first, so a long
 * list cannot use up the server's MaxAuthTries before the working key or the
 * password; before the first run no key works and ssh offers the first key, then
 * the password. The key files go in a private temp directory removed when `use`
 * finishes.
 */
const withOperatorIdentity = async <T>(
  operatorKeys: string,
  host: string,
  use: (sshCommonArgs: string, keys: string[]) => Promise<T>,
): Promise<T> => {
  const keys = parseSshPublicKeys(operatorKeysField, operatorKeys)
  return withSshPublicKeyIdentities(
    keys,
    "publickey,password",
    async (_allKeys, select) => {
      const { sshCommonArgs } = await select((args) =>
        probeSshLogin(`root@${host}`, args),
      )
      return use(sshCommonArgs, keys)
    },
    { destination: `root@${host}` },
  )
}

export { withOperatorIdentity }
