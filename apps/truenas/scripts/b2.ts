/**
 * The parts of Backblaze's v4 native API that the TrueNAS bucket's scripts use.
 * No key or token goes into an error message.
 */

export const bucketName = "smith-simms-family-truenas"

/** The 1Password item of the read-only key, and its fields. */
export const readKeyItem = "truenas-b2-verify"
export const readKeyFields = { id: "key-id", key: "application-key" }

/** To list and to download. listBuckets also returns the bucket's lifecycle rules. */
export const readCapabilities = ["listBuckets", "listFiles", "readFiles"]

const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"

export type Key = { id: string; key: string }

export type Account = {
  accountId: string
  apiUrl: string
  downloadUrl: string
  token: string
  capabilities: string[]
  buckets: { id: string; name: string | null }[] | null
  namePrefix: string | null
  /** When the key ends, in milliseconds since 1970; null for one that does not. */
  expiresAt: number | null
}

/** A key id is not a secret, but its ending is enough to tell keys apart. */
export const ending = (id: string): string => `...${id.slice(-4)}`

// A parse error quotes the body, and an answer can hold a key or a token.
const json = async (response: Response, name: string): Promise<any> => {
  try {
    return await response.json()
  } catch {
    throw new Error(
      `Backblaze answered ${name} with ${response.status} and no JSON`,
    )
  }
}

export const call = async (
  request: typeof fetch,
  account: Account,
  name: string,
  body: Record<string, unknown>,
): Promise<any> => {
  const response = await request(`${account.apiUrl}/b2api/v4/${name}`, {
    method: "POST",
    headers: {
      Authorization: account.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })
  const answer = await json(response, name)
  if (response.status !== 200) {
    throw new Error(
      `Backblaze refused ${name}: ${response.status} ${answer.code}`,
    )
  }
  return answer
}

/** Signs in with a key. Undefined when Backblaze no longer accepts it. */
export const authorize = async (
  request: typeof fetch,
  key: Key,
): Promise<Account | undefined> => {
  const response = await request(authorizeUrl, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${key.id}:${key.key}`).toString("base64")}`,
    },
  })
  if (response.status === 401) return undefined
  const answer = await json(response, "b2_authorize_account")
  if (response.status !== 200) {
    throw new Error(
      `Backblaze refused to sign in the key ${ending(key.id)}: ${response.status} ${answer.code}`,
    )
  }
  const { apiUrl, downloadUrl, allowed } = answer.apiInfo.storageApi
  return {
    accountId: answer.accountId,
    apiUrl,
    downloadUrl,
    token: answer.authorizationToken,
    capabilities: allowed.capabilities,
    buckets: allowed.buckets,
    namePrefix: allowed.namePrefix,
    expiresAt: answer.applicationKeyExpirationTimestamp ?? null,
  }
}

/** Whether the key has exactly the read rights, in the bucket alone. */
export const onlyReads = (account: Account): boolean =>
  account.capabilities.length === readCapabilities.length &&
  readCapabilities.every((c) => account.capabilities.includes(c)) &&
  account.namePrefix === null &&
  account.buckets?.length === 1 &&
  account.buckets[0].name === bucketName

export const describe = (account: Account | undefined): string => {
  if (!account) return "refused by Backblaze"
  const where = account.buckets
    ? account.buckets.map((b) => b.name ?? b.id).join(", ")
    : "every bucket"
  return `${where}; ${[...account.capabilities].sort().join(", ")}`
}
