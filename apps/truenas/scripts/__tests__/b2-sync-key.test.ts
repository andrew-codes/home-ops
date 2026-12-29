// Source: the ask that a deploy hands the NAS only a Backblaze key that Backblaze
// accepts and that has what a cloud sync needs, says which of these failed, and
// never prints a key.
import { whySyncCannotUse } from "../b2-sync-key"

const key = { id: "00089ce101831890000000021", key: "K000do-not-print-0021" }
const token = "4_do-not-print"
const accountId = "89ce10183189"
const syncRights = ["listBuckets", "listFiles", "readFiles", "writeFiles"]
const ours = "smith-simms-family-truenas"
const second = "another-bucket"
const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
const listUrl = "https://api004.backblazeb2.com/b2api/v4/b2_list_buckets"

// The parts of the answer that Backblaze's v4 reference documents and a key's
// limits are in.
const answer = (
  allowed: Record<string, unknown>,
  apiUrl = "https://api004.backblazeb2.com",
) => ({
  accountId,
  applicationKeyExpirationTimestamp: null,
  authorizationToken: token,
  apiInfo: {
    storageApi: {
      apiUrl,
      downloadUrl: "https://f004.backblazeb2.com",
      allowed,
    },
  },
})
const limited = (names: (string | null)[]) =>
  names.map((name, index) => ({ id: `98599c3ea130c1c8a311081${index}`, name }))
const narrow = {
  capabilities: syncRights,
  buckets: limited([ours]) as unknown,
  namePrefix: null as string | null,
}
const accountWide = { ...narrow, buckets: null }

const subsets = <T>(items: T[]): T[][] =>
  items.reduce<T[][]>(
    (all, item) => [...all, ...all.map((some) => [...some, item])],
    [[]],
  )

const backblaze = jest.fn<Promise<Response>, Parameters<typeof fetch>>()

describe("whySyncCannotUse", () => {
  const realFetch = global.fetch
  beforeEach(() => {
    global.fetch = backblaze
  })
  afterAll(() => {
    global.fetch = realFetch
  })
  // An account with these buckets. As documented, asking for one by its name in a
  // JSON body gives a list with that bucket, or an empty one.
  const account = (allowed: Record<string, unknown>, names: string[]) =>
    backblaze.mockImplementation(async (url, init) => {
      if (url === authorizeUrl) {
        return new Response(JSON.stringify(answer(allowed)))
      }
      if (
        new Headers(init!.headers).get("content-type") !== "application/json"
      ) {
        return new Response("{}", { status: 400 })
      }
      const { bucketName } = JSON.parse(String(init!.body))
      return new Response(
        JSON.stringify({
          buckets: names
            .filter((name) => name === bucketName)
            .map((name) => ({ accountId, bucketName: name })),
        }),
      )
    })

  // Rule: a key passes only when Backblaze accepts it, it has all four rights a sync
  // uses, and it reaches every bucket the syncs upload to with no name prefix.
  // Bounded: every subset of the four rights, alone, with deleteFiles or with other
  // rights; a limit to every subset of four buckets, one of them deleted; no limit,
  // in an account with every subset of three buckets; three prefixes; one bucket or
  // two to reach.
  it("passes a key exactly when a sync can use it", async () => {
    const scopes = [
      ...subsets([ours, second, "home-ops-velero", null]).map((names) => ({
        buckets: limited(names),
        inAccount: [ours, second, "home-ops-velero"],
        reached: names,
      })),
      ...subsets([ours, second, "home-ops-velero"]).map((names) => ({
        buckets: null,
        inAccount: names,
        reached: names as (string | null)[],
      })),
    ]
    let cases = 0
    for (const rights of subsets(syncRights)) {
      for (const others of [
        [],
        ["deleteFiles"],
        ["shareFiles", "writeBuckets", "writeKeys"],
      ]) {
        for (const { buckets, inAccount, reached } of scopes) {
          for (const namePrefix of [null, "", "tm-"]) {
            for (const needed of [[ours], [second, ours]]) {
              const allowed = {
                capabilities: [...others, ...rights],
                buckets,
                namePrefix,
              }
              account(allowed, inAccount)

              const why = await whySyncCannotUse(key, needed)

              const usable =
                rights.length === 4 &&
                needed.every((bucket) => reached.includes(bucket)) &&
                namePrefix !== "tm-"
              if ((why === undefined) !== usable) {
                throw new Error(
                  `${why}: ${JSON.stringify({ allowed, inAccount, needed })}`,
                )
              }
              cases += 1
            }
          }
        }
      }
    }
    expect(cases).toBe(16 * 3 * (16 + 8) * 3 * 2)
  })

  it("passes no key on any other status, whatever the answer holds", async () => {
    for (let status = 201; status <= 599; status += 1) {
      const empty = [204, 205, 304].includes(status)
      const body = empty ? null : JSON.stringify(answer(narrow))
      backblaze.mockImplementation(async () => new Response(body, { status }))

      expect([status, await whySyncCannotUse(key, [ours])]).toEqual([
        status,
        status === 401
          ? "Backblaze refuses it"
          : `the check with Backblaze could not be completed (it answered HTTP ${status})`,
      ])
    }
  })

  it("names everything a key lacks", async () => {
    account(
      {
        capabilities: ["listBuckets", "readFiles"],
        buckets: limited(["home-ops-velero"]),
        namePrefix: "tm-",
      },
      [],
    )

    expect(await whySyncCannotUse(key, [second, ours, ours])).toBe(
      "it does not have listFiles, writeFiles, and it does not reach the bucket another-bucket, smith-simms-family-truenas, and it only reaches files that start with a name prefix",
    )
  })

  it("does not pass a key without a bucket limit that is of another account", async () => {
    account(accountWide, ["a-bucket-of-another-account"])

    expect(await whySyncCannotUse(key, [ours])).toBe(
      "it does not reach the bucket smith-simms-family-truenas",
    )
  })

  const without = (field: string) =>
    JSON.stringify(answer(narrow), (name, value) =>
      name === field ? undefined : value,
    )
  it.each([
    ...[
      "accountId",
      "authorizationToken",
      "apiUrl",
      "allowed",
      "capabilities",
      "buckets",
      "namePrefix",
    ].map((field) => [
      `an answer without ${field}`,
      without(field),
      "its answer is not complete",
    ]),
    [
      "buckets in another form",
      JSON.stringify(answer({ ...narrow, buckets: ours })),
      "its answer is not complete",
    ],
    ["null", "null", "its answer is not complete"],
    ["a page that is not JSON", `<html>${token}</html>`, "SyntaxError"],
  ])(
    "does not pass a key on %s, and quotes none of it",
    async (_, body, why) => {
      // The list has the bucket, so only the sign-in's answer can hold the key back.
      backblaze.mockImplementation(
        async (url) =>
          new Response(
            url === authorizeUrl
              ? body
              : JSON.stringify({ buckets: [{ bucketName: ours }] }),
          ),
      )

      expect(await whySyncCannotUse(key, [ours])).toBe(
        `the check with Backblaze could not be completed (${why})`,
      )
    },
  )

  it.each([
    ["an error", "{}", 503, "it answered HTTP 503"],
    ["a refusal", "{}", 401, "it answered HTTP 401"],
    ["an answer without buckets", "{}", 200, "its answer is not complete"],
  ])(
    "does not pass a key when the list of buckets is %s",
    async (_, body, status, why) => {
      backblaze.mockImplementation(async (url) =>
        url === authorizeUrl
          ? new Response(JSON.stringify(answer(accountWide)))
          : new Response(body, { status }),
      )

      expect(await whySyncCannotUse(key, [ours])).toBe(
        `the check with Backblaze could not be completed (${why})`,
      )
    },
  )

  it("does not pass a key when Backblaze cannot be reached", async () => {
    backblaze.mockRejectedValue(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(), { code: "ENOTFOUND" }),
      }),
    )

    expect(await whySyncCannotUse(key, [ours])).toBe(
      "the check with Backblaze could not be completed (ENOTFOUND)",
    )
  })

  it.each([
    "http://api004.backblazeb2.com",
    "https://api004.backblazeb2.com.example.org",
    "https://example.org/api004.backblazeb2.com",
    "https://api004.backblazeb2.com@example.org",
    "https://api004.backblazeb2.com:8443",
  ])("sends the token to no other address, such as %s", async (apiUrl) => {
    backblaze.mockImplementation(
      async () => new Response(JSON.stringify(answer(accountWide, apiUrl))),
    )

    expect(await whySyncCannotUse(key, [ours])).toBe(
      "the check with Backblaze could not be completed (its answer names an address that is not Backblaze's)",
    )
    expect(backblaze.mock.calls.map(([url]) => url)).toEqual([authorizeUrl])
  })

  it.each([authorizeUrl, listUrl])(
    "takes no other server's answer when %s redirects",
    async (moved) => {
      // As fetch does, gives the answer of the other server unless told not to.
      backblaze.mockImplementation(async (url, init) =>
        url === moved && init!.redirect === "manual"
          ? new Response(null, { status: 302 })
          : new Response(
              JSON.stringify({
                ...answer(accountWide),
                buckets: [{ bucketName: ours }],
              }),
            ),
      )

      expect(await whySyncCannotUse(key, [ours])).toBe(
        "the check with Backblaze could not be completed (it answered HTTP 302)",
      )
    },
  )

  it.each([authorizeUrl, listUrl])(
    "does not wait forever for %s",
    async (silent) => {
      const soon = AbortSignal.timeout(50)
      const limit = jest.spyOn(AbortSignal, "timeout").mockReturnValue(soon)
      backblaze.mockImplementation((url, init) =>
        url === silent
          ? new Promise((_resolve, reject) => {
              const signal = init!.signal!
              signal.addEventListener("abort", () => reject(signal.reason))
            })
          : Promise.resolve(new Response(JSON.stringify(answer(accountWide)))),
      )

      expect(await whySyncCannotUse(key, [ours])).toBe(
        "the check with Backblaze could not be completed (TimeoutError)",
      )
      limit.mockRestore()
    },
  )

  it("asks Backblaze's v4 calls with the key and the token in a header, not in the address", async () => {
    account(accountWide, [ours])

    await whySyncCannotUse(key, [ours])

    const [[signInUrl, signIn], [bucketsUrl, buckets]] = backblaze.mock.calls
    expect([signInUrl, bucketsUrl]).toEqual([authorizeUrl, listUrl])
    const { Authorization } = signIn!.headers as Record<string, string>
    expect(Buffer.from(Authorization.slice(6), "base64").toString()).toBe(
      `${key.id}:${key.key}`,
    )
    expect(buckets).toMatchObject({
      method: "POST",
      headers: { Authorization: token },
    })
    expect(JSON.parse(String(buckets!.body))).toEqual({
      accountId,
      bucketName: ours,
    })
  })
})
