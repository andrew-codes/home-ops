/**
 * Asks Backblaze what an application key may do and says why TrueNAS's cloud
 * syncs cannot use it. What it says holds no key, no token and nothing from
 * Backblaze's answer.
 */

// v4, because the earlier versions refuse a key that is limited to several buckets.
const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"

// What rclone, the program TrueNAS syncs with, calls: it lists, uploads, hides what
// was removed (writeFiles) and copies a file in place to change its modification
// time (readFiles and writeFiles). It never needs deleteFiles, so a key without it
// passes.
const syncCapabilities = ["listBuckets", "listFiles", "readFiles", "writeFiles"]

type Key = { id: string; key: string }

const notChecked = (why: string): string =>
  `the check with Backblaze could not be completed (${why})`

/** Undefined when a sync to every one of these buckets can use the key. */
const whySyncCannotUse = async (
  key: Key,
  buckets: ReadonlyArray<string>,
): Promise<string | undefined> => {
  let answer: any
  try {
    const response = await fetch(authorizeUrl, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${key.id}:${key.key}`).toString("base64")}`,
      },
      signal: AbortSignal.timeout(30_000),
    })
    if (response.status === 401) return "Backblaze refuses it"
    if (response.status !== 200) {
      return notChecked(`it answered HTTP ${response.status}`)
    }
    answer = await response.json()
  } catch (error: any) {
    // Never the message: a parse error quotes the answer, which holds a token.
    return notChecked(error?.cause?.code ?? error?.name)
  }

  const allowed = answer?.apiInfo?.storageApi?.allowed
  // Backblaze leaves the buckets out, or null, for a key that reaches them all.
  const reached = allowed?.buckets ?? undefined
  if (
    !Array.isArray(allowed?.capabilities) ||
    !(reached === undefined || Array.isArray(reached))
  ) {
    return notChecked("its answer does not say what the key may do")
  }

  const missing = syncCapabilities.filter(
    (capability) => !allowed.capabilities.includes(capability),
  )
  const outside = buckets.filter(
    (bucket) => reached?.every((one: any) => one?.name !== bucket) ?? false,
  )
  const problems = [
    missing.length > 0 && `it does not have ${missing.join(", ")}`,
    outside.length > 0 && `it does not reach the bucket ${outside.join(", ")}`,
    allowed.namePrefix && "it only reaches files that start with a name prefix",
  ].filter(Boolean)
  return problems.length > 0 ? problems.join(", and ") : undefined
}

export { whySyncCannotUse }
