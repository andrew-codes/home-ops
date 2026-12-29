// Source: the ask that a deploy hands the NAS only a Backblaze key that Backblaze
// accepts and that has what a cloud sync needs, says which of these failed, and
// never prints a key.
import { whySyncCannotUse } from "../b2-sync-key"

const key = { id: "00089ce101831890000000021", key: "K000do-not-print-0021" }
const token = "4_do-not-print"
const syncRights = ["listBuckets", "listFiles", "readFiles", "writeFiles"]
const ours = "smith-simms-family-truenas"
const second = "another-bucket"

type Allowed = {
  capabilities?: unknown
  buckets?: unknown
  namePrefix?: string | null
}

// The parts of the answer that Backblaze's v4 reference documents and a key's
// limits are in.
const answer = (allowed: Allowed) => ({
  accountId: "89ce10183189",
  applicationKeyExpirationTimestamp: null,
  authorizationToken: token,
  apiInfo: {
    storageApi: {
      apiUrl: "https://api004.backblazeb2.com",
      downloadUrl: "https://f004.backblazeb2.com",
      allowed,
    },
  },
})
const limited = (names: (string | null)[]) =>
  names.map((name, index) => ({ id: `98599c3ea130c1c8a311081${index}`, name }))
const narrow = {
  capabilities: syncRights,
  buckets: limited([ours]),
  namePrefix: null,
}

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
  const answers = (body: string | null, status = 200) =>
    backblaze.mockImplementation(async () => new Response(body, { status }))

  // Rule: a key passes only when Backblaze accepts it, it has all four rights a sync
  // uses, and it reaches every bucket the syncs upload to with no name prefix.
  // Bounded: every subset of the four rights, alone, with deleteFiles or with other
  // rights; every subset of four buckets, one of them deleted, or no bucket limit;
  // three prefixes; one bucket or two to reach.
  it("passes a key exactly when a sync can use it", async () => {
    let cases = 0
    for (const rights of subsets(syncRights)) {
      for (const others of [
        [],
        ["deleteFiles"],
        ["shareFiles", "writeBuckets", "writeKeys"],
      ]) {
        for (const names of [
          undefined,
          null,
          ...subsets([ours, second, "home-ops-velero", null]),
        ]) {
          for (const namePrefix of [null, "", "tm-"]) {
            for (const needed of [[ours], [second, ours]]) {
              const allowed = {
                capabilities: [...others, ...rights],
                buckets: names && limited(names),
                namePrefix,
              }
              answers(JSON.stringify(answer(allowed)))

              const why = await whySyncCannotUse(key, needed)

              const usable =
                rights.length === 4 &&
                (!names || needed.every((bucket) => names.includes(bucket))) &&
                namePrefix !== "tm-"
              if ((why === undefined) !== usable) {
                throw new Error(
                  `${why}: ${JSON.stringify({ allowed, needed })}`,
                )
              }
              cases += 1
            }
          }
        }
      }
    }
    expect(cases).toBe(16 * 3 * 18 * 3 * 2)
  })

  it("passes no key on any other status, whatever the answer holds", async () => {
    for (let status = 201; status <= 599; status += 1) {
      const empty = [204, 205, 304].includes(status)
      answers(empty ? null : JSON.stringify(answer(narrow)), status)

      expect([status, await whySyncCannotUse(key, [ours])]).toEqual([
        status,
        status === 401
          ? "Backblaze refuses it"
          : `the check with Backblaze could not be completed (it answered HTTP ${status})`,
      ])
    }
  })

  it("names everything a key lacks", async () => {
    answers(
      JSON.stringify(
        answer({
          capabilities: ["listBuckets", "readFiles"],
          buckets: limited(["home-ops-velero"]),
          namePrefix: "tm-",
        }),
      ),
    )

    expect(await whySyncCannotUse(key, [second, ours])).toBe(
      "it does not have listFiles, writeFiles, and it does not reach the bucket another-bucket, smith-simms-family-truenas, and it only reaches files that start with a name prefix",
    )
  })

  it.each([
    ["a page that is not JSON", `<html>${token}</html>`, "SyntaxError"],
    [
      "no rights",
      JSON.stringify(answer({ buckets: null })),
      "its answer does not say what the key may do",
    ],
    [
      "buckets in another form",
      JSON.stringify(answer({ ...narrow, buckets: ours })),
      "its answer does not say what the key may do",
    ],
    ["null", "null", "its answer does not say what the key may do"],
  ])(
    "does not pass a key on %s, and quotes none of it",
    async (_, body, why) => {
      answers(body)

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

  it("does not wait forever for an answer", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    jest.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1))
    backblaze.mockImplementation(
      (_, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!
          signal.addEventListener("abort", () => reject(signal.reason))
        }),
    )

    expect(await whySyncCannotUse(key, [ours])).toBe(
      "the check with Backblaze could not be completed (TimeoutError)",
    )
  })

  it("asks Backblaze's v4 sign-in with the key in a header, not in the address", async () => {
    answers(JSON.stringify(answer(narrow)))

    await whySyncCannotUse(key, [ours])

    const [url, init] = backblaze.mock.calls[0]
    expect(url).toBe(
      "https://api.backblazeb2.com/b2api/v4/b2_authorize_account",
    )
    const { Authorization } = init!.headers as Record<string, string>
    expect(Buffer.from(Authorization.slice(6), "base64").toString()).toBe(
      `${key.id}:${key.key}`,
    )
  })
})
