import { probeSshLogin } from "@ha/ssh-public-keys"

/**
 * Whether the operator can log in over SSH right now. A read-only probe: it
 * runs `exit` there, trusts no host key and writes no known_hosts entry (a Mac
 * that was wiped has a new host key, and the probe must not care).
 */
const canLogin = (
  ip: string,
  username: string,
  sshCommonArgs: string,
  connectTimeoutSeconds = 5,
): Promise<boolean> =>
  probeSshLogin(`${username}@${ip}`, sshCommonArgs, { connectTimeoutSeconds })

export { canLogin }
