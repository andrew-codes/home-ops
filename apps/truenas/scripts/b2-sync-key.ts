/**
 * Asks Backblaze what an application key may do and says why TrueNAS's cloud
 * syncs cannot use it. What it says holds no key, no token and nothing from
 * Backblaze's answers.
 */

// v4, because the earlier versions refuse a key that is limited to several buckets.
const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"

// What rclone, the program TrueNAS syncs with, calls: it lists, uploads, hides what
// was removed (writeFiles) and copies a file in place to change its modification
// time (readFiles and writeFiles). It never needs deleteFiles, so a key without it
// passes.
const syncCapabilities = ["listBuckets", "listFiles", "readFiles", "writeFiles"]

// The only addresses that get the token of a sign-in.
const backblazeAddress = /^https:\/\/[a-z0-9-]+\.backblazeb2\.com$/

type Key = { id: string; key: string }

type SyncVars = {
  truenas_cloudsync_bucket: string
  truenas_cloudsync_defaults: { bucket?: string }
  truenas_cloudsync_tasks: ReadonlyArray<{ path: string; bucket?: string }>
}

/**
 * Every bucket the cloud sync tasks upload to, picked as tasks/cloudsync.yml picks
 * it: the task's own, else the one all tasks share, else truenas/b2-bucket, else
 * the one in vars/cloudsync.yml.
 */
const syncBuckets = (vars: SyncVars, b2Bucket: string | undefined): string[] =>
  vars.truenas_cloudsync_tasks.map(
    (task) =>
      ({
        bucket: b2Bucket || vars.truenas_cloudsync_bucket,
        ...vars.truenas_cloudsync_defaults,
        ...task,
      }).bucket,
  )

const incomplete = "its answer is not complete"

/** Its message is safe to show. */
class NotChecked extends Error {}

const answerOf = async (response: Response): Promise<any> => {
  if (response.status !== 200) {
    throw new NotChecked(`it answered HTTP ${response.status}`)
  }
  return response.json()
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== ""

// Backblaze sends null, and never leaves the field out, for a key with no bucket
// limit or no name prefix.
const isComplete = (answer: any): boolean => {
  const storage = answer?.apiInfo?.storageApi
  const allowed = storage?.allowed
  return (
    [answer?.accountId, answer?.authorizationToken, storage?.apiUrl].every(
      isText,
    ) &&
    Array.isArray(allowed?.capabilities) &&
    (allowed.buckets === null || Array.isArray(allowed.buckets)) &&
    (allowed.namePrefix === null || typeof allowed.namePrefix === "string")
  )
}

/** Undefined when a sync to every one of these buckets can use the key. */
const whySyncCannotUse = async (
  key: Key,
  buckets: ReadonlyArray<string>,
): Promise<string | undefined> => {
  const wanted = [...new Set(buckets)]
  // fetch follows a redirect by itself, and another server's answer shows nothing
  // about the key.
  const limits = {
    signal: AbortSignal.timeout(30_000),
    redirect: "manual",
  } as const
  try {
    const signIn = await fetch(authorizeUrl, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${key.id}:${key.key}`).toString("base64")}`,
      },
      ...limits,
    })
    if (signIn.status === 401) return "Backblaze refuses it"
    const answer = await answerOf(signIn)
    if (!isComplete(answer)) throw new NotChecked(incomplete)
    const { accountId, authorizationToken, apiInfo } = answer
    const { apiUrl, allowed } = apiInfo.storageApi

    const missing = syncCapabilities.filter(
      (capability) => !allowed.capabilities.includes(capability),
    )

    // A key with no bucket limit reaches its own account's buckets only, and that
    // can be another account than the one the syncs upload to.
    const isInAccount = async (bucketName: string): Promise<boolean> => {
      if (!backblazeAddress.test(apiUrl)) {
        throw new NotChecked(
          "its answer names an address that is not Backblaze's",
        )
      }
      const list = await answerOf(
        await fetch(`${apiUrl}/b2api/v4/b2_list_buckets`, {
          method: "POST",
          headers: {
            Authorization: authorizationToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ accountId, bucketName }),
          ...limits,
        }),
      )
      if (!Array.isArray(list?.buckets)) throw new NotChecked(incomplete)
      return list.buckets.some((one: any) => one?.bucketName === bucketName)
    }
    const outside: string[] = []
    for (const bucket of wanted) {
      const reached = allowed.buckets
        ? allowed.buckets.some((one: any) => one?.name === bucket)
        : missing.includes("listBuckets") || (await isInAccount(bucket))
      if (!reached) outside.push(bucket)
    }

    const problems = [
      missing.length > 0 && `it does not have ${missing.join(", ")}`,
      outside.length > 0 &&
        `it does not reach the bucket ${outside.join(", ")}`,
      allowed.namePrefix &&
        "it only reaches files that start with a name prefix",
    ].filter(Boolean)
    return problems.length > 0 ? problems.join(", and ") : undefined
  } catch (error: any) {
    // Never another error's message: a parse error quotes the answer, which holds
    // a token.
    const why =
      error instanceof NotChecked
        ? error.message
        : (error?.cause?.code ?? error?.name)
    return `the check with Backblaze could not be completed (${why})`
  }
}

export { backblazeAddress, syncBuckets, syncCapabilities, whySyncCannotUse }
