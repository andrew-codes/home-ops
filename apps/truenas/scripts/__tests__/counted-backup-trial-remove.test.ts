// Source: the choice to verify ownership first and remove only confirmed leftovers
// of the counted backup trial.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) =>
    use({ ownConnectionArgs: ["-o", "ControlPath=none"], sshArgs: [] }),
}))

import run, { type RemovePorts } from "../counted-backup-trial-remove"

const keyName = "smith-simms-truenas-counted-2cb8798c"
const keyId = "004aaaaaaaaaaaa0000000000"
const night = "counted/failed-attempt-trial"
const gaming = "counted/gaming-pc-trial"
const secrets = ["secret-admin", "secret-key"]
const s3ApiUrl = "https://s3.us-west-004.backblazeb2.com"
const [savedItem, requestItem] = ["saved-item-id", "request-item-id"]
const targets = {
  gaming: 'the task "Counted backup trial - gaming-pc"',
  night: 'the task "Counted backup trial - failed attempt"',
  credential: 'the credential "Backblaze B2 counted backups"',
  key: `the Backblaze key ${keyName}`,
  request: `the 1Password item "truenas-counted-backups request ${keyName}"`,
  saved: 'the 1Password item "truenas-counted-backups"',
}

// TrueNAS: a stand-in that keeps its state in a file, and can fail a write before
// or after doing it.
const midclt = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
args = [a for a in sys.argv[2:] if a != "-j"]
method, args = args[0], [json.loads(a) for a in args[1:]]
state = json.load(open(f"{root}/state.json"))

def save():
    json.dump(state, open(f"{root}/state.json", "w"))

def fail():
    print("secret-key", file=sys.stderr)
    sys.exit(1)

if method.endswith(".query"):
    print(json.dumps(state[method]))
    sys.exit(0)
state["writes"].append(method)
broken = state["breakWrite"] == len(state["writes"])
if method == state.get("keeps"):
    # Answers without deleting.
    save()
    print("false")
    sys.exit(0)
if broken and not state["afterDoing"]:
    save()
    fail()
answer = True
if method == "cloud_backup.delete":
    state["cloud_backup.query"] = [t for t in state["cloud_backup.query"] if t["id"] != args[0]]
    if args[0] == 2 and state.get("comesBack"):
        state["cloud_backup.query"].append(state["comesBack"])
elif method == "cloudsync.credentials.delete":
    state["cloudsync.credentials.query"] = [c for c in state["cloudsync.credentials.query"] if c["id"] != args[0]]
else:
    fail()
save()
if broken:
    fail()
print(json.dumps(answer))
`

const dirs: string[] = []
afterAll(() => {
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

/** The NAS as the trial left it. */
const makeNas = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-remove-"))
  dirs.push(dir)
  fs.writeFileSync(path.join(dir, "midclt"), midclt, { mode: 0o755 })
  const fixture = "/mnt/tank/counted-backup-trial-fixture"
  const task = (id: number, name: string, folder: string, source: string) => ({
    id,
    description: `Counted backup trial - ${name}`,
    attributes: { bucket: "smith-simms-family-truenas", folder },
    path: source,
    enabled: false,
    snapshot: source !== fixture,
    keep_last: 4,
    pre_script: "",
    post_script: "",
    args: "",
    include: [],
    exclude: [],
    cache_path: null,
    absolute_paths: false,
    credentials: { id: 3 },
    job: null,
  })
  const state = {
    writes: [] as string[],
    keeps: "",
    comesBack: null as unknown,
    breakWrite: 0,
    afterDoing: false,
    "cloudsync.credentials.query": [
      {
        id: 2,
        name: "live",
        provider: { type: "B2", account: "another" },
      },
      {
        id: 3,
        name: "Backblaze B2 counted backups",
        provider: {
          type: "S3",
          access_key_id: keyId,
          endpoint: s3ApiUrl,
          region: "us-west-004",
        },
      },
    ],
    "cloud_backup.query": [
      task(1, "gaming-pc", gaming, "/mnt/tank/backups/windows/gaming-pc"),
      task(2, "failed attempt", night, fixture),
    ],
    "cloudsync.query": [1, 2, 3, 4, 5, 6].map((id) => ({
      id,
      description: `sync ${id}`,
      enabled: true,
      credentials: { id: 2 },
      job: null,
    })),
  }
  const file = path.join(dir, "state.json")
  fs.writeFileSync(file, JSON.stringify(state))
  const read = (): typeof state => JSON.parse(fs.readFileSync(file, "utf8"))
  const change = (edit: (s: any) => void) => {
    const s = read()
    edit(s)
    fs.writeFileSync(file, JSON.stringify(s))
  }
  return { dir, read, change }
}

const world = () => {
  const nas = makeNas()
  const w = {
    nas,
    keys: [
      {
        keyName,
        applicationKeyId: keyId,
        capabilities: [
          "listAllBucketNames",
          "listBuckets",
          "listFiles",
          "readFiles",
          "writeFiles",
          "deleteFiles",
        ],
        namePrefix: "counted/",
        bucketIds: ["bucket-id"],
      },
    ] as any[],
    rules: [
      {
        fileNamePrefix: "",
        daysFromHidingToDeleting: 3,
        daysFromUploadingToHiding: null,
      },
    ],
    items: [
      {
        id: savedItem,
        title: "truenas-counted-backups",
        version: 1,
        fields: [
          { label: "s3-key-id", value: keyId },
          { label: "s3-key", value: secrets[1] },
        ],
      },
      {
        id: requestItem,
        title: `truenas-counted-backups request ${keyName}`,
        version: 1,
        fields: [],
      },
    ] as any[],
    /** Every removal that took effect at Backblaze or 1Password, in order. */
    gone: [] as string[],
    calls: 0,
    breakCall: 0,
    afterDoing: false,
    afterNas: () => {},
  }
  /** Runs one outside call, which fails before or after its effect when asked. */
  const outside = <T>(effect: () => T): T | undefined => {
    const broken = ++w.calls === w.breakCall
    if (broken && !w.afterDoing) return undefined
    const answer = effect()
    return broken ? undefined : answer
  }
  const ports: RemovePorts = {
    fetch: async (input: any, init: any) => {
      const name = String(input).split("/").pop()!
      const body = init?.body ? JSON.parse(init.body) : {}
      const answer = outside((): unknown => {
        switch (name) {
          case "b2_authorize_account":
            return {
              accountId: "account",
              authorizationToken: "token",
              apiInfo: {
                storageApi: {
                  apiUrl: "https://api004.backblazeb2.com",
                  s3ApiUrl,
                  allowed: { capabilities: [], buckets: null },
                },
              },
            }
          case "b2_list_buckets":
            return {
              buckets: [{ bucketId: "bucket-id", lifecycleRules: w.rules }],
            }
          case "b2_list_keys":
            return { keys: w.keys }
          case "b2_delete_key":
            w.keys = w.keys.filter(
              (k) => k.applicationKeyId !== body.applicationKeyId,
            )
            w.gone.push("key")
            return {}
          default:
            throw new Error(`unexpected ${name}`)
        }
      })
      return new Response(answer ? JSON.stringify(answer) : secrets.join(), {
        status: answer ? 200 : 500,
      })
    },
    run: (command, args) => {
      // The signing request that makes 1Password ask for the SSH key.
      if (command === "ssh-keygen") {
        const signed = outside(() => true)
        return { status: signed ? 0 : 1, stdout: "", stderr: "" }
      }
      expect(command).toBe("op")
      expect(args.join(" ")).toContain("--account account-id")
      const answer = outside((): unknown => {
        if (args[1] === "list") return w.items
        if (args[1] === "delete") {
          expect(args).toContain("--archive")
          w.items = w.items.filter((i) => i.id !== args[2])
          w.gone.push(args[2])
          return {}
        }
        expect(args[1]).toBe("get")
        if (args[2] === "backblaze-master-key") {
          return {
            fields: [
              { label: "key-id", value: "000id" },
              { label: "password", value: secrets[0] },
            ],
          }
        }
        return w.items.find((i) => i.id === args[2])
      })
      return {
        status: answer ? 0 : 1,
        stdout: answer ? JSON.stringify(answer) : secrets.join(),
        stderr: answer ? "" : secrets.join(),
      }
    },
    // Runs the very program the command sends.
    nas: (args, input) => {
      const answer = outside(() => {
        const program = args.at(-1)!.replace(/^python3 -c '|'$/g, "")
        const done = spawnSync("python3", ["-c", program], {
          input,
          encoding: "utf8",
          env: { ...process.env, PATH: `${nas.dir}:${process.env.PATH}` },
        })
        expect(done.stderr).toBe("")
        expect(done.stdout).not.toContain("secret")
        w.afterNas()
        return { status: done.status, stdout: done.stdout }
      })
      return answer ?? { status: 255, stdout: "" }
    },
  }
  return { w, ports }
}

const configurationApi = { get: async () => "ssh-ed25519 AAAA" } as any
const remove = (ports: RemovePorts) =>
  run(configurationApi, undefined, undefined, ports)

/** Everything the command may remove, and everything it must leave. */
const expectFinished = (w: ReturnType<typeof world>["w"]) => {
  expect(w.gone).toEqual(["key", requestItem, savedItem])
  const nas = w.nas.read()
  expect(nas["cloud_backup.query"]).toEqual([])
  expect(nas["cloudsync.credentials.query"].map((c) => c.id)).toEqual([2])
  expect(nas["cloudsync.query"]).toHaveLength(6)
}

const untouched = (w: ReturnType<typeof world>["w"]) => {
  expect(w.gone).toEqual([])
  expect(w.nas.read().writes).toEqual([])
}

const settings = {
  OP_VAULT: "home-ops",
  OP_ACCOUNT: "account-id",
  TRIAL_ITEM_ID: savedItem,
  TRIAL_REQUEST_ITEM_ID: requestItem,
  TRIAL_TASK_IDS: "1,2",
  TRIAL_CREDENTIAL_ID: "3",
  TRIAL_KEY_ENDING: "0000",
}

/** Which of the things the command may remove are really there. */
const there = (w: ReturnType<typeof world>["w"]) => {
  const nas = w.nas.read()
  const ids = [
    ...nas["cloud_backup.query"].map((t) => `task ${t.id}`),
    ...nas["cloudsync.credentials.query"].map((c) => `credential ${c.id}`),
    ...w.items.map((i) => i.id),
  ]
  return {
    [targets.gaming]: ids.includes("task 1"),
    [targets.night]: ids.includes("task 2"),
    [targets.credential]: ids.includes("credential 3"),
    [targets.key]: w.keys.length > 0,
    [targets.request]: ids.includes(requestItem),
    [targets.saved]: ids.includes(savedItem),
  }
}
/** What the receipt says of each. */
const receipt = (): Record<string, string> =>
  Object.fromEntries(
    info.mock.calls
      .map(([line]) =>
        /^(.*): (removed by this run|was already absent|still there|could not be verified)\.$/.exec(
          line,
        ),
      )
      .filter(Boolean)
      .map((match) => [match![1], match![2]]),
  )

/** Every line the run printed about one thing. */
const linesOn = (target: string): string[] =>
  info.mock.calls.map(([line]) => line).filter((line) => line.includes(target))

describe("removing the counted backup trial's leftovers", () => {
  beforeEach(() => {
    Object.assign(process.env, settings)
    info.mockClear()
  })

  it("removes the tasks, credential, key and items, and says what stays", async () => {
    const { w, ports } = world()
    await remove(ports)

    expectFinished(w)
    expect(w.nas.read().writes).toEqual([
      "cloud_backup.delete",
      "cloud_backup.delete",
      "cloudsync.credentials.delete",
    ])
    const said = info.mock.calls.join("\n")
    expect(said).toContain("Stays, not read or touched: every stored file")
    expect(receipt()).toEqual(
      Object.fromEntries(
        Object.values(targets).map((t) => [t, "removed by this run"]),
      ),
    )
    for (const secret of [...secrets, keyId]) expect(said).not.toContain(secret)
    expect(info).toHaveBeenLastCalledWith(
      "REMOVED: the trial's tasks, credential, key and 1Password items.",
    )
  })

  it.each(Object.keys(settings))("needs %s", async (name) => {
    delete process.env[name]
    const { w, ports } = world()

    await expect(remove(ports)).rejects.toThrow(`set ${name}`)

    expect(w.calls).toBe(0)
  })

  it("stops when a sync changes while it removes", async () => {
    const { w, ports } = world()
    let runs = 0
    w.afterNas = () => {
      if (++runs === 1) {
        w.nas.change((s) => (s["cloudsync.query"][0].enabled = false))
      }
    }

    await expect(remove(ports)).rejects.toThrow("changed")

    untouched(w)
  })

  it.each([
    ["cloud_backup.delete", targets.gaming],
    ["cloudsync.credentials.delete", targets.credential],
  ])(
    "does not call a thing removed when %s leaves it listed",
    async (method, target) => {
      const { w, ports } = world()
      w.nas.change((s) => (s.keeps = method))

      await expect(remove(ports)).rejects.toThrow("still lists")

      expect(linesOn(target)).toEqual([`${target}: still there.`])
      expect(w.gone).toEqual([])
    },
  )

  it.each([
    ["as it was", "still holds", {}],
    ["changed", "not as the trial made it", { enabled: true }],
    ["renamed", "not as listed", { description: "renamed" }],
  ])(
    "does not call a task removed when TrueNAS lists it again %s",
    async (_how, why, change) => {
      const { w, ports } = world()
      w.nas.change(
        (s) =>
          (s.comesBack = { ...s["cloud_backup.query"][0], ...(change as any) }),
      )

      const error = await remove(ports).catch((e: Error) => e.message)

      if (why !== "not as listed") expect(error).toContain(why)
      expect(linesOn(targets.gaming)).toEqual([
        `${targets.gaming}: still there.`,
      ])
      expect(receipt()[targets.night]).toBe("removed by this run")
      expect(w.gone).toEqual([])
    },
  )

  it.each(["as it was", "renamed"])(
    "does not call an item removed when 1Password lists it again %s",
    async (how) => {
      const { w, ports } = world()
      const request = w.items[1]
      const real = ports.run
      ports.run = (command, args, options) => {
        const done = real(command, args, options)
        if (args[1] === "delete" && args[2] === savedItem) {
          w.items.push(
            how === "renamed" ? { ...request, title: "renamed" } : request,
          )
        }
        return done
      }

      await expect(remove(ports)).rejects.toThrow("Stopped")

      expect(receipt()[targets.request]).toBe("still there")
      expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/^REMOVED/))
    },
  )

  it("says a key is still there when it is listed changed after its deletion", async () => {
    const { w, ports } = world()
    const key = { ...w.keys[0], namePrefix: null }
    const real = ports.fetch
    ports.fetch = async (input: any, init: any) => {
      const done = await real(input, init)
      if (String(input).endsWith("b2_delete_key")) w.keys = [key]
      return done
    }

    await expect(remove(ports)).rejects.toThrow("is not the trial's")

    expect(receipt()[targets.key]).toBe("still there")
  })

  const others = "0".repeat(64)
  it.each([
    ["a removed name of its own", 0, { removed: secrets, present: [], others }],
    ["a listed name of its own", 0, { removed: [], present: secrets, others }],
    [
      "a digest of its own",
      0,
      { removed: [], present: [], others: "secret-key" },
    ],
    [
      "a reason of its own",
      1,
      { removed: [], still: [], stopped: "secret-key" },
    ],
    ["no document", 1, "secret-key"],
  ])("prints nothing of a NAS reply with %s", async (_what, status, said) => {
    const { w, ports } = world()
    ports.nas = () => ({ status, stdout: JSON.stringify(said) })

    const error = await remove(ports).catch((e: Error) => e.message)

    expect(error).toContain("its reply could not be read")
    for (const secret of secrets) {
      expect(error + info.mock.calls.join()).not.toContain(secret)
    }
    expect(w.gone).toEqual([])
  })

  it.each([
    ["the removal", 2, []],
    ["the read-back", 3, ["key", requestItem, savedItem]],
  ])(
    "stops when %s says it is done and still lists a task",
    async (_what, at, gone) => {
      const { w, ports } = world()
      const real = ports.nas
      let runs = 0
      ports.nas = (...args) => {
        const done = real(...args)
        if (++runs !== at) return done
        const said = { ...JSON.parse(done.stdout), present: [targets.gaming] }
        return { ...done, stdout: JSON.stringify(said) }
      }

      await expect(remove(ports)).rejects.toThrow("still lists")

      expect(linesOn(targets.gaming)).toEqual([
        `${targets.gaming}: still there.`,
      ])
      expect(w.gone).toEqual(gone)
    },
  )

  // Bounded check: one difference from what the trial made at a time.
  const differences: [string, (w: any) => void][] = [
    ...(
      [
        ["an enabled task", (s) => (s["cloud_backup.query"][0].enabled = true)],
        ["a task's script", (s) => (s["cloud_backup.query"][1].args = "-x")],
        [
          "a task on another credential",
          (s) => (s["cloud_backup.query"][0].credentials.id = 2),
        ],
        [
          "a running task",
          (s) => (s["cloud_backup.query"][1].job = { state: "RUNNING" }),
        ],
        [
          "a second task of a name",
          (s) =>
            s["cloud_backup.query"].push({
              ...s["cloud_backup.query"][0],
              id: 9,
            }),
        ],
        [
          "the credential's key",
          (s) =>
            (s["cloudsync.credentials.query"][1].provider.access_key_id = "x"),
        ],
        [
          "a second holder of the key",
          (s) =>
            s["cloudsync.credentials.query"].push({
              ...s["cloudsync.credentials.query"][1],
              id: 9,
              name: "a copy",
            }),
        ],
        [
          "another task using the credential",
          (s) =>
            s["cloud_backup.query"].push({
              ...s["cloud_backup.query"][0],
              id: 9,
              description: "another",
            }),
        ],
        [
          "a sync using the credential",
          (s) => (s["cloudsync.query"][0].credentials.id = 3),
        ],
      ] as [string, (s: any) => void][]
    ).map(
      ([what, edit]) =>
        [what, (w: any) => w.nas.change(edit)] as [string, (w: any) => void],
    ),
    [
      "a renamed task",
      (w) =>
        w.nas.change(
          (s: any) => (s["cloud_backup.query"][0].description = "renamed"),
        ),
    ],
    [
      "the credential's endpoint",
      (w) =>
        w.nas.change(
          (s: any) =>
            (s["cloudsync.credentials.query"][1].provider.endpoint =
              "https://s3.eu-central-003.backblazeb2.com"),
        ),
    ],
    [
      "the credential's region",
      (w) =>
        w.nas.change(
          (s: any) =>
            (s["cloudsync.credentials.query"][1].provider.region = "x"),
        ),
    ],
    [
      "a renamed task on another credential",
      (w) =>
        w.nas.change((s: any) => {
          s["cloud_backup.query"][0].description = "renamed"
          s["cloud_backup.query"][0].credentials.id = 2
        }),
    ],
    [
      "a renamed credential on another key",
      (w) =>
        w.nas.change((s: any) => {
          s["cloudsync.credentials.query"][1].name = "renamed"
          s["cloudsync.credentials.query"][1].provider.access_key_id = "x"
        }),
    ],
    [
      "a task under another ID",
      (w) => w.nas.change((s: any) => (s["cloud_backup.query"][0].id = 9)),
    ],
    ["a key of another ending", () => (process.env.TRIAL_KEY_ENDING = "9999")],
    ["the key's reach", (w) => (w.keys[0].namePrefix = null)],
    ["the key's rights", (w) => w.keys[0].capabilities.push("deleteKeys")],
    ["the key's bucket", (w) => (w.keys[0].bucketIds = ["other"])],
    [
      "a second key of the name",
      (w) => w.keys.push({ ...w.keys[0], applicationKeyId: "004b" }),
    ],
    ["an edited item", (w) => (w.items[0].version = 2)],
    ["a renamed item", (w) => (w.items[0].title = "renamed")],
    ["a renamed request item", (w) => (w.items[1].title = "renamed")],
    [
      "another item of a title",
      (w) => w.items.push({ ...w.items[1], id: "x" }),
    ],
    ["another key in the item", (w) => (w.items[0].fields[0].value = "004b")],
    ["the saved item gone, the key not", (w) => w.items.shift()],
    ["a changed rule", (w) => (w.rules[0].daysFromHidingToDeleting = 30)],
  ]
  it.each(differences)("changes nothing on %s", async (_what, edit) => {
    const { w, ports } = world()
    edit(w)

    await expect(remove(ports)).rejects.toThrow()

    untouched(w)
  })

  // Bounded check: one stop in a run, at every outside call, before and after its
  // effect, then run again.
  it("finishes after a stop at any call, removing nothing else", async () => {
    const whole = world()
    await remove(whole.ports)
    for (const afterDoing of [false, true]) {
      for (let broken = 1; broken <= whole.w.calls; broken++) {
        const { w, ports } = world()
        Object.assign(w, { breakCall: broken, afterDoing })
        info.mockClear()

        const error = await remove(ports).then(
          () => {
            throw new Error(`call ${broken} failed and the run went on`)
          },
          (failed: Error) => failed.message,
        )
        for (const secret of secrets) {
          expect(error + info.mock.calls.join()).not.toContain(secret)
        }
        const left = there(w)
        for (const [target, said] of Object.entries(receipt())) {
          if (said === "removed by this run") expect(left[target]).toBe(false)
          if (said === "was already absent") expect(left[target]).toBe(false)
          if (said === "still there") expect(left[target]).toBe(true)
        }
        w.breakCall = 0
        info.mockClear()
        await remove(ports)

        expect(receipt()).toEqual(
          Object.fromEntries(
            Object.entries(left).map(([target, held]) => [
              target,
              held ? "removed by this run" : "was already absent",
            ]),
          ),
        )

        expectFinished(w)
      }
    }
  }, 300_000)

  // The same at every write on the NAS.
  it("finishes after a stop at any write on the NAS", async () => {
    for (const afterDoing of [false, true]) {
      for (let broken = 1; broken <= 3; broken++) {
        const { w, ports } = world()
        w.nas.change((s) =>
          Object.assign(s, { breakWrite: broken, afterDoing }),
        )

        await expect(remove(ports)).rejects.toThrow("Stopped on the NAS")
        const left = there(w)
        for (const [target, said] of Object.entries(receipt())) {
          if (said === "removed by this run") expect(left[target]).toBe(false)
          if (said === "still there") expect(left[target]).toBe(true)
        }
        info.mockClear()
        await remove(ports)

        expectFinished(w)
      }
    }
  }, 120_000)
})
