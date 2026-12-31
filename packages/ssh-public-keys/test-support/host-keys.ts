import { createHash } from "node:crypto"

/** A whole ed25519 public key line that no machine holds, the same one each time for a name. */
const standInHostKey = (name: string): string => {
  const type = Buffer.from("ssh-ed25519")
  const data = createHash("sha256").update(name).digest()
  const sized = (part: Buffer) =>
    Buffer.concat([Buffer.from([0, 0, 0, part.length]), part])
  return `${type} ${Buffer.concat([sized(type), sized(data)]).toString("base64")}`
}

/**
 * The first lines of a stand-in ssh: a question that offers no credential hears that the saved key
 * answered. Every other call goes on to the lines after these.
 */
const answersTheQuestion = `[ "$1" = -G ] && exit 0
for word; do
  [ "$previous" = -E ] && log="$word"
  [ "$word" = PubkeyAuthentication=no ] && question=1
  previous="$word"
done
if [ "$question" ]; then
  printf '%s\\n' 'debug1: Host is known and matches the ED25519 host key.' \\
    'debug1: SSH2_MSG_SERVICE_ACCEPT received' >"\${log:-/dev/stderr}"
  exit 255
fi`

export { answersTheQuestion, standInHostKey }
