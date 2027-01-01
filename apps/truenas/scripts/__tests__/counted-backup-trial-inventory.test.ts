// Source: the choice to verify ownership first and remove only confirmed leftovers
// of the counted backup trial.
import { createHash } from "node:crypto"
import { brotliDecompressSync } from "node:zlib"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) =>
    use({ ownConnectionArgs: ["-o", "ControlPath=none"], sshArgs: [] }),
}))

const packs = jest.fn()
jest.mock("node:zlib", () => {
  const zlib = jest.requireActual("node:zlib")
  return {
    ...zlib,
    brotliCompressSync: (data: string) => {
      packs()
      return zlib.brotliCompressSync(data)
    },
  }
})

import run, { type InventoryPorts } from "../counted-backup-trial-inventory"

const keyName = "smith-simms-truenas-counted-2cb8798c"
const keyId = "004aaaaaaaaaaaa0000000016"
const secrets = ["secret-admin", "secret-key", "secret-restic"]
const night = "counted/failed-attempt-trial"

const version = (fileName: string, fileId: string, action = "upload") => ({
  fileName,
  fileId,
  action,
  contentLength: 1,
  uploadTimestamp: 1798814869319,
})
const [indexed, keyFile] = ["a".repeat(64), "b".repeat(64)]
// A name's versions come newest first.
const listed = [
  version(`${night}/config`, "4_zb_current"),
  version(`${night}/config`, "older"),
  version(`${night}/index/${indexed}`, "marker", "hide"),
  version(`${night}/index/${indexed}`, "hidden"),
  version(`${night}/keys/${keyFile}`, "key-file"),
  version(`${night}/pasted-secret`, "odd"),
  version("counted/gaming-pc-trial/config", "gaming"),
  version("counted/other-secret/config", "other-folder"),
]
const trialKey = {
  keyName,
  applicationKeyId: keyId,
  capabilities: ["listFiles", "deleteFiles"],
  namePrefix: "counted/",
  bucketIds: ["b"],
}

/** `broken` names the outside call that fails, by its number. */
const world = (broken = 0) => {
  const calls: string[] = []
  const w = {
    keys: [trialKey],
    files: listed,
    opened: true,
    nas: {
      tasks: [] as any[],
      credentials: [] as any[],
      usersOfThoseCredentials: [] as any[],
      cloudSyncs: [] as any[],
      cronJobs: [] as any[],
      fixture: null as any,
    },
    names: ["config", `index/${"a".repeat(64)}`],
    snapshots: [] as any[],
    rules: ["three days"] as any[],
    nasStatus: 0,
    sent: {} as any,
  }
  const argsOfOp: string[][] = []
  let count = 0
  const call = (what: string) => {
    calls.push(what)
    return ++count === broken
  }
  const ports: InventoryPorts = {
    fetch: async (input: any) => {
      const name = String(input).split("/").pop()!
      const failed = call(name)
      const answers: Record<string, unknown> = {
        b2_authorize_account: {
          accountId: "account",
          authorizationToken: "token",
          apiInfo: {
            storageApi: {
              apiUrl: "https://api004.backblazeb2.com",
              allowed: { capabilities: [], buckets: null, namePrefix: null },
            },
          },
        },
        b2_list_buckets: {
          buckets: [{ bucketId: "b", lifecycleRules: w.rules }],
        },
        b2_list_keys: {
          keys: [...w.keys, { keyName: "another", applicationKeyId: "other" }],
        },
        b2_list_file_versions: { files: w.files },
      }
      if (!(name in answers)) throw new Error(`unexpected ${name}`)
      return new Response(
        failed ? secrets.join() : JSON.stringify(answers[name]),
        { status: failed ? 500 : 200 },
      )
    },
    run: (command, args) => {
      const verb = `${command} ${args[0]} ${args[1]}`
      const failed = call(verb)
      if (command === "op") argsOfOp.push(args)
      const answers: Record<string, unknown> = {
        "op account get": { id: "the-account" },
        "op vault get": { id: "the-vault" },
        "op item list": [
          { id: "a", title: "truenas-counted-backups", version: 1 },
          { id: "c", title: "truenas" },
        ],
        "op item get": {
          fields: (args[2] === "a"
            ? [
                ["s3-key-id", keyId],
                ["s3-key", secrets[1]],
                ["restic-password", secrets[2]],
              ]
            : [
                ["key-id", "000id"],
                ["password", secrets[0]],
              ]
          ).map(([label, value]) => ({ label, value })),
        },
      }
      if (command === "op" && !(verb in answers)) {
        throw new Error(`unexpected ${verb}`)
      }
      return {
        status: failed ? 1 : 0,
        stdout: failed ? secrets.join() : JSON.stringify(answers[verb]),
        stderr: failed ? secrets.join() : "",
      }
    },
    nas: (_args, input) => {
      w.sent = JSON.parse(input)
      const failed = call("nas")
      // A run that ignored the status would take this for the answer.
      return {
        status: failed ? 1 : w.nasStatus,
        stdout: JSON.stringify({
          ...w.nas,
          repository: {
            opened: w.opened,
            files: w.names,
            snapshots: w.snapshots,
          },
        }),
      }
    },
  }
  return { calls, ports, w, argsOfOp }
}

/** The sections between the first and the last line, each read by its name. */
const printed = (): Record<string, any> =>
  Object.fromEntries(
    String(info.mock.calls[0][0])
      .split("\n")
      .slice(1, -1)
      .map((line) => {
        const colon = line.indexOf(": ")
        return [line.slice(0, colon), JSON.parse(line.slice(colon + 2))]
      }),
  )
const versionRows = (): string[][] =>
  JSON.parse(
    brotliDecompressSync(
      Buffer.from(printed().failedNightVersions.brotliBase64, "base64"),
    ).toString(),
  )

// What Nx printed after the command's last line when it was run by hand, with the
// connection address made up.
const nxTrailer = `


 NX   Successfully ran target counted-backup-trial-inventory for project truenas and 1 task it depends on


  Run duration:      48.0s
  Cache:             0/2 hit (0%)
  Critical path:     48.0s (2 tasks)
  Recoverable time:  <1ms

  Recommendations:
    - Drastically reduce your run duration by sharing a cache across your team and CI → https://cloud.nx.app/connect/XXXXXXXXXX.
    - Speed up or split the longest tasks on the critical path:
        truenas:counted-backup-trial-inventory    47.7s`.split("\n")

const configurationApi = { get: async () => "ssh-ed25519 AAAA" } as any

describe("the counted backup trial's inventory", () => {
  beforeEach(() => {
    process.env.OP_VAULT = "home-ops"
    info.mockClear()
  })

  const inventory = (ports: InventoryPorts) =>
    run(configurationApi, undefined, undefined, ports)

  it("prints what ties each thing to the trial, and no secret", async () => {
    const { ports, w, argsOfOp } = world()
    await inventory(ports)

    expect(w.sent.openRepository).toBe(true)
    for (const args of argsOfOp.slice(1)) {
      expect(args.join(" ")).toContain("--account the-account")
    }
    for (const args of argsOfOp.filter((a) => a[0] === "item")) {
      expect(args.join(" ")).toContain("--vault the-vault")
    }
    const found = printed()
    expect(found.onePassword.items.first.map((i: any) => i.id)).toEqual(["a"])
    expect(found.keys.first).toEqual([
      expect.objectContaining({ isSavedId: true, onlyThisBucket: true }),
    ])
    // Only a name's newest upload is compared with the opened repository.
    expect(versionRows()).toEqual([
      ["config", "current", "upload", 1798814869319, "nameOnly"],
      ["config", "=older", "upload", 1798814869319, "unproven"],
      [`index/${indexed}`, "=marker", "hide", 1798814869319, "unproven"],
      [`index/${indexed}`, "=hidden", "upload", 1798814869319, "unproven"],
      [`keys/${keyFile}`, "=key-file", "upload", 1798814869319, "unproven"],
    ])
    expect(found.failedNightVersions).toMatchObject({
      count: 5,
      shown: 5,
      idPrefix: "4_zb_",
    })
    expect(found.otherVersions).toMatchObject({
      gamingPc: 1,
      elsewhere: 1,
      otherNamesInTheFailedNight: 1,
    })
    const lines = String(info.mock.calls[0][0]).split("\n")
    expect(lines[0]).toBe("INVENTORY START: 9 sections follow.")
    expect(lines.at(-1)).toBe("INVENTORY END: 9 sections.")
    expect(lines).toHaveLength(11)
    // No name but restic's own is shown.
    expect(lines.join()).not.toMatch(/pasted-secret|other-secret/)
    const said = info.mock.calls.join()
    for (const secret of [...secrets, keyId]) {
      expect(said).not.toContain(secret)
    }
    expect(info).toHaveBeenLastCalledWith("NOTHING WAS CHANGED.")
  })

  it("does not open a repository for another key or of more than the trial wrote", async () => {
    const cases: ((w: any) => void)[] = [
      (w) => (w.keys = []),
      (w) => (w.keys = [{ ...trialKey, namePrefix: "" }]),
      (w) => (w.keys = [{ ...trialKey, bucketIds: ["another"] }]),
      (w) => (w.keys = [trialKey, { ...trialKey, applicationKeyId: "004b" }]),
      (w) => (w.files = [{ ...listed[0], contentLength: 20_000_000 }]),
      (w) => (w.files = Array(201).fill(listed[0])),
    ]
    for (const change of cases) {
      const { ports, w } = world()
      change(w)
      w.opened = false
      info.mockClear()

      await inventory(ports)

      expect(w.sent.openRepository).toBe(false)
      expect(versionRows().map((row) => row[4])).not.toContain("nameOnly")
      expect(printed().snapshots.unproven).toBe("the repository was not opened")
    }
  })

  it("fits the kept end of the output with all it could have to say", async () => {
    const { ports, w } = world()
    const many = (of: any) => Array(40).fill(of)
    const hash = (i: number) =>
      createHash("sha256").update(String(i)).digest("hex")
    w.names = Array.from({ length: 450 }, (_, i) => `data/00/${hash(i)}`)
    w.files = w.names.map((n, i) =>
      version(`${night}/${n}`, `4_zb_${hash(i + 500).slice(0, 70)}`),
    )
    const asMade = Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [`setting_${i}`, false]),
    )
    w.nas = {
      tasks: many({ id: 1, trialName: "x".repeat(40), credential: 3, asMade }),
      credentials: many({ id: 3, trialName: true, s3: true }),
      usersOfThoseCredentials: many({ kind: "backup", id: 1 }),
      cloudSyncs: many({ id: 1, enabled: true, credential: 2 }),
      cronJobs: many({ id: 1, removesTheFixture: true }),
      fixture: {
        isFolder: true,
        ownedByMe: true,
        files: many({ trialName: "file-0.txt", asWritten: true }),
      },
    }
    w.snapshots = many({
      id: "a".repeat(64),
      time: "2027-01-01T09:49:59.499550295-05:00",
      ofTheFixture: true,
    })
    w.rules = many({ fileNamePrefix: "", daysFromHidingToDeleting: 3 })

    packs.mockClear()
    await inventory(ports)

    // At most one packing for each of the 200 rows ever tried, and two more.
    expect(packs.mock.calls.length).toBeLessThanOrEqual(202)

    // What the terminal step keeps: the last 200 lines, then 16,000 characters.
    const output = [
      ...info.mock.calls
        .join("\n")
        .split("\n")
        .map((line) => `truenas: info: ${line}`),
      ...nxTrailer,
    ]
    const kept = output.slice(-200).join("\n").slice(-16_000)
    expect(kept).toContain("INVENTORY START: 9 sections follow.")
    expect(kept).toContain("INVENTORY END: 9 sections.")
    const { failedNightVersions: night450, tasks } = printed()
    expect(tasks.unproven).toBe("38 not shown")
    expect(night450.count).toBe(450)
    expect(night450.shown).toBeGreaterThan(60)
    expect(night450.unproven).toBe(`${450 - night450.shown} not shown`)
    expect(versionRows()).toHaveLength(night450.shown)
    expect(versionRows()[0]).toEqual([
      `data/00/${hash(0)}`,
      hash(500).slice(0, 70),
      "upload",
      1798814869319,
      "nameOnly",
    ])
  })

  it("says whether the rules are the three-day policy, and stops if too long", async () => {
    const rule = {
      fileNamePrefix: "",
      daysFromHidingToDeleting: 3,
      daysFromUploadingToHiding: null,
    }
    const cases: [object[], boolean][] = [
      [[rule], true],
      [[{ ...rule, daysFromHidingToDeleting: 30 }], false],
      [[{ ...rule, daysFromUploadingToHiding: 1 }], false],
      [[{ ...rule, fileNamePrefix: "counted/" }], false],
      [[rule, { ...rule, fileNamePrefix: "counted/" }], false],
    ]
    for (const [rules, isTheThreeDayRule] of cases) {
      const { ports, w } = world()
      w.rules = rules
      info.mockClear()

      await inventory(ports)

      expect(printed().lifecycleRules).toMatchObject({ isTheThreeDayRule })
    }

    const { ports, w } = world()
    w.keys = [{ ...trialKey, capabilities: ["x".repeat(13_000)] }]
    w.files = []
    info.mockClear()
    await expect(inventory(ports)).rejects.toThrow("too long to be kept")
    expect(info).not.toHaveBeenCalled()
  })

  it("names the NAS command that failed and shows nothing it wrote", async () => {
    for (const [status, said] of [
      [14, "exited 14: restic failed."],
      [255, "exited 255."],
    ] as const) {
      const { ports, w } = world()
      w.nasStatus = status

      await expect(inventory(ports)).rejects.toThrow(
        new Error(`The NAS part ${said}`),
      )
    }
  })

  // Bounded check: every outside call of a run, failing in turn.
  it("only reads and prints no secret, whichever call fails", async () => {
    const all = world()
    await inventory(all.ports)
    for (let broken = 1; broken <= all.calls.length; broken++) {
      info.mockClear()
      const { calls, ports } = world(broken)

      const error = await inventory(ports).then(
        () => {
          throw new Error(`call ${broken} failed and the run went on`)
        },
        (failed: Error) => failed.message,
      )

      for (const secret of secrets) {
        expect(error + info.mock.calls.join()).not.toContain(secret)
      }
      // The stand-ins throw on any call that is not one of these reads.
      expect(calls).toEqual(all.calls.slice(0, calls.length))
    }
    expect(
      all.calls.filter((c) => /delete|create|edit|update/.test(c)),
    ).toEqual([])
  })
})
