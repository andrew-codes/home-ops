import {
  parseSshPublicKeys,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"

const operatorKeysField = "proxmox-ssh-key/public"

/**
 * Builds the ssh options for logging in to pve-next as root: offer only the operator
 * keys the playbook authorizes (IdentitiesOnly plus one public key file per key, so
 * ssh offers just the matching agent keys and never exhausts MaxAuthTries), with the
 * password as the fallback for the first run. The 1Password field holds one public key
 * per line; it is checked before anything is written to pve-next. The key files go in a
 * private temp directory that is removed when `use` finishes.
 */
const withOperatorIdentity = async <T>(
  operatorKeys: string,
  use: (sshCommonArgs: string, keys: string[]) => Promise<T>,
): Promise<T> => {
  const keys = parseSshPublicKeys(operatorKeysField, operatorKeys)
  return withSshPublicKeyIdentities(keys, "publickey,password", (args) =>
    use(args, keys),
  )
}

export { withOperatorIdentity }
