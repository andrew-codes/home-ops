import {
  parseSshPublicKeys,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"

const operatorKeysField = "proxmox-ssh-key/public"

/** What a playbook run needs to log in to pve-next as root. */
type OperatorLogin = {
  /** Ansible's ssh options, for runPlaybook's vars. */
  vars: Record<string, string>
  /** The root password when the run logs in with it, for runPlaybook's secretVars. */
  secretVars: Record<string, string>
}

/**
 * Builds the login to pve-next as root: offer only the one operator key that logs
 * in, or the password on the first run, before any key does. The 1Password field
 * holds one public key per line and is checked before anything is written to
 * pve-next. Each key is tried on its own connection first, so a long list cannot
 * use up the server's MaxAuthTries before the working key or the password; before
 * the first run no key works and the deploy offers the password alone. The key
 * files go in a private temp directory removed when `use` finishes.
 *
 * Only that password login hands the root password to Ansible, and Ansible hands it
 * to ssh through sshpass and a pipe. Its default since ansible-core 2.19, ssh's
 * askpass helper, puts the password in a /dev/shm segment for every ssh command,
 * and a deploy ended by kill -9 leaves that segment until the computer restarts.
 */
const withOperatorIdentity = async <T>(
  operatorKeys: string,
  host: MachineHost,
  rootPassword: string,
  use: (login: OperatorLogin, keys: string[]) => Promise<T>,
): Promise<T> => {
  const keys = parseSshPublicKeys(operatorKeysField, operatorKeys)
  const destination = `root@${host.address}`
  return withSshPublicKeyIdentities(
    keys,
    "publickey,password",
    async (select) => {
      const { ansibleVars, found } = await select((args) =>
        probeSshLogin(destination, args),
      )
      const login: OperatorLogin = found
        ? { vars: ansibleVars, secretVars: {} }
        : {
            vars: { ...ansibleVars, ansible_ssh_password_mechanism: "sshpass" },
            secretVars: { ansible_password: rootPassword },
          }
      return use(login, keys)
    },
    { destination, host },
  )
}

export type { OperatorLogin }
export { withOperatorIdentity }
