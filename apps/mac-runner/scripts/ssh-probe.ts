import { probeSshLogin } from "@ha/ssh-public-keys"

/**
 * Whether the operator can log in over SSH right now: a read-only probe held to the host key
 * options of every deploy connection (host-trust.ts), so a Mac whose key is not the remembered
 * one reads as "no" and gets no password.
 */
const canLogin = (
  destination: string,
  sshCommonArgs: string,
  hostKeyArgs: ReadonlyArray<string>,
  connectTimeoutSeconds = 5,
): Promise<boolean> =>
  probeSshLogin(destination, sshCommonArgs, {
    connectTimeoutSeconds,
    hostKeyArgs,
  })

export { canLogin }
