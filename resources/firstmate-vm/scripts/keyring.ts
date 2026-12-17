import { parseSshPublicKeys } from "@ha/ssh-public-keys"

/**
 * The keyring password as base64 of its UTF-8 bytes, the form the host file holds. Encoded
 * here so that no character of it is read as an Ansible template on the way there.
 * unlock-keyring takes one line, so a password with a line break could never open anything.
 */
const keyringPasswordBase64 = (password: string): string => {
  if (/[\r\n]/.test(password)) {
    throw new Error(
      'Configuration value "firstmate-vm/keyring-password" must be one line.',
    )
  }
  return Buffer.from(password, "utf8").toString("base64")
}

/**
 * The phone's one public key as `<type> <base64>`, ready to follow the restriction in
 * authorized_keys. The comment is dropped, so nothing typed into the field but the key
 * itself reaches the guest. A key that also logs the operator in is refused: sshd would
 * take the unrestricted line.
 */
const phoneUnlockKey = (field: string, operatorKeys: string[]): string => {
  const name = "firstmate-vm/phone-unlock-key"
  const keys = parseSshPublicKeys(name, field)
  if (keys.length !== 1) {
    throw new Error(`${name} must hold exactly one public key, the phone's.`)
  }
  const [type, data] = keys[0].split(" ")
  if (operatorKeys.some((key) => key.split(" ")[1] === data)) {
    throw new Error(
      `${name} holds a key that firstmate-vm/public also lists, which would give the phone a shell. Make a new key for the phone.`,
    )
  }
  return `${type} ${data}`
}

export { keyringPasswordBase64, phoneUnlockKey }
