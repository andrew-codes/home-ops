import { probeSshLogin } from "@ha/ssh-public-keys"

/**
 * Whether the operator can log in over SSH right now. A read-only probe that
 * remembers the Mac's host key the first time and refuses a different one later:
 * the deploy sends the admin password over the connection it vets, so a changed
 * key (a wiped Mac, or an impostor) stops here until the old key is forgotten by
 * hand (README, "After a wipe").
 */
const canLogin = (
  ip: string,
  username: string,
  sshCommonArgs: string,
  connectTimeoutSeconds = 5,
): Promise<boolean> =>
  probeSshLogin(`${username}@${ip}`, sshCommonArgs, {
    connectTimeoutSeconds,
    strictHostKeys: true,
  })

export { canLogin }
