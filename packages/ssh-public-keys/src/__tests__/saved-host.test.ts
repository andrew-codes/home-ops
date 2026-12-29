import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { standInHostKey } from "../../test-support/host-keys"
import { machines, savedHost, savedHosts, type MachineName } from "../index"

const missing = (name: string) =>
  new Error(`"${name.split("/")[0]}" isn't an item in the "home-ops" vault.`)

/** A vault that answers as `op read` does: it throws for a field that is not there. */
const vault = (fields: Record<string, string | Error>) => {
  const asked: string[] = []
  return {
    asked,
    get: async (name: string) => {
      asked.push(name)
      const value = fields[name] ?? missing(name)
      if (value instanceof Error) throw value
      return value
    },
  }
}

const address = { "pve-next/host": "192.0.2.5" }
const place = "pve-next/ssh-host-key"
const copy = "proxmox-firstmate-ssh/host-key-pve-next"
const key = standInHostKey("the machine")
const older = standInHostKey("the machine before its rebuild")

const outsideAJob = process.env.HOME_OPS_KNOWN_HOSTS
beforeEach(() => {
  delete process.env.HOME_OPS_KNOWN_HOSTS
})
afterAll(() => {
  if (outsideAJob !== undefined) process.env.HOME_OPS_KNOWN_HOSTS = outsideAJob
})

test("a machine's own field is its saved key, whatever the older copy says", async () => {
  await expect(
    savedHost(
      vault({ ...address, [place]: `${key} root@pve\n`, [copy]: older }),
      "pve-next",
    ),
  ).resolves.toEqual({
    machine: "pve-next",
    address: "192.0.2.5",
    hostKey: key,
  })
})

test.each([
  ["is not there", {}],
  ["is empty", { [place]: "\n" }],
])("the copy counts while the machine's own field %s", async (_when, own) => {
  const { hostKey } = await savedHost(
    vault({ ...address, ...own, [copy]: older }),
    "pve-next",
  )
  expect(hostKey).toBe(older)
})

// The copy may be the key from before a rebuild, so only a missing field may give way to it.
test("a field that could not be read stops the deploy, and the copy is not used", async () => {
  const api = vault({
    ...address,
    [place]: new Error("connection reset by peer"),
    [copy]: older,
  })
  await expect(savedHost(api, "pve-next")).rejects.toThrow(
    `The SSH host key saved for pve-next (${place} in 1Password) cannot be used, so nothing was sent to it: connection reset by peer`,
  )
  expect(api.asked).not.toContain(copy)
})

test.each([
  ["a fingerprint", "SHA256:7n3rO2"],
  ["a key cut short", key.slice(0, -8)],
  ["two keys", `${key}\n${older}`],
  ["a whole known_hosts line", `192.0.2.5 ${key}`],
])("a field that holds %s stops the deploy", async (_what, saved) => {
  await expect(
    savedHost(vault({ ...address, [place]: saved, [copy]: older }), "pve-next"),
  ).rejects.toThrow(
    `(${place} in 1Password) cannot be used, so nothing was sent to it`,
  )
})

test("a machine with no saved key is refused with the command that saves one", async () => {
  await expect(savedHost(vault(address), "pve-next")).rejects.toThrow(
    "No SSH host key is saved for pve-next, so nothing was sent to it. Save it with: scripts/bin/save-host-key pve-next",
  )
})

test("an empty address is refused by the name of its field", async () => {
  await expect(
    savedHost(vault({ "pve-next/host": " ", [place]: key }), "pve-next"),
  ).rejects.toThrow(`"pve-next/host" in 1Password) is empty`)
})

test("several machines come back in the order they were named", async () => {
  const hosts = await savedHosts(
    vault({
      "pihole/ip": "192.0.2.2",
      "pihole/ssh-host-key": key,
      "pihole2/ip": "192.0.2.3",
      "pihole2/ssh-host-key": older,
    }),
    ["pihole2", "pihole"],
  )
  expect(hosts).toEqual([
    { machine: "pihole2", address: "192.0.2.3", hostKey: older },
    { machine: "pihole", address: "192.0.2.2", hostKey: key },
  ])
})

describe("in a job of the reviewed list", () => {
  let folder: string
  const given = async (lines: string[]) => {
    process.env.HOME_OPS_KNOWN_HOSTS = join(folder, "known_hosts")
    await writeFile(process.env.HOME_OPS_KNOWN_HOSTS, `${lines.join("\n")}\n`)
  }
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "saved-host-"))
  })
  afterEach(() => rm(folder, { recursive: true, force: true }))

  test("the key is the one the job was given, and no key field is read", async () => {
    await given([`192.0.2.50 ${older}`, `192.0.2.5 ${key}`])
    const api = vault({ ...address, [place]: older })
    const { hostKey } = await savedHost(api, "pve-next")
    expect(hostKey).toBe(key)
    expect(api.asked).toEqual(["pve-next/host"])
  })

  test.each([
    ["none", [`192.0.2.50 ${key}`], 0],
    ["two", [`192.0.2.5 ${key}`, `192.0.2.5 ${older}`], 2],
  ])(
    "%s for the machine's address stops the deploy",
    async (_how, lines, count) => {
      await given(lines)
      await expect(savedHost(vault(address), "pve-next")).rejects.toThrow(
        `This job was given ${count} host keys for 192.0.2.5, not one. Nothing was sent to it.`,
      )
    },
  )
})

// These plays compare the key of their machine themselves, against the item their own rebuild saves.
const comparedByTheirPlay = ["k8s-ci", "windows-ci", "mac-mini"]

// HOO-1363: "The rebuild saves it, and the next deploy goes on" holds for the reviewed jobs too: one
// that read only the older copy would refuse the machine for good, since nothing can edit that copy.
test("a job reads each machine's key from the same places, in the same order, as a deploy does", () => {
  type File = { host?: string; hostKey?: string; olderHostKey?: string }
  const jobs: Record<string, { files?: Record<string, File | File[]> }> =
    JSON.parse(
      readFileSync(
        join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
        "utf8",
      ),
    )
  const field = (name?: string) => name && `op://home-ops/${name}`
  const places = Object.values(
    machines as Record<string, { address: string } & File>,
  ).map(({ address: at, hostKey, olderHostKey }) => ({
    host: field(at),
    hostKey: field(hostKey),
    olderHostKey: field(olderHostKey),
  }))
  const pinned = Object.values(jobs)
    .flatMap(({ files = {} }) => Object.values(files).flat())
    .filter(({ hostKey }) => hostKey)
  const compared = pinned.filter(({ host }) =>
    places.some((place) => place.host === host),
  )
  expect(compared.length).toBeGreaterThan(0)
  for (const file of compared) {
    expect(places).toContainEqual(file)
  }
  expect(
    [
      ...new Set(
        pinned
          .filter((file) => !compared.includes(file))
          .map(({ hostKey }) => hostKey),
      ),
    ].sort(),
  ).toEqual(
    comparedByTheirPlay
      .map((name) => field(`${name}-firstmate-ssh/host-key`))
      .sort(),
  )
})
