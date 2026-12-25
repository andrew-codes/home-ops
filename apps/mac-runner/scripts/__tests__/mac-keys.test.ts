import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readKeys } from "../host"

// Intent: the captain's "add firstmate's SSH public key to the Mac mini's deployed key list in
// home-ops, for that Mac only ... every key already allowed must stay". The fingerprint is the
// one the captain named, typed here, never read from the file under test.
const firstmateFingerprint =
  "SHA256:uGDtVxaLf8rPKpKileH+tb3GIY3i+c8tCj53hcr6ay0"

const fingerprintOf = (key: string): string => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-runner-keys-"))
  try {
    const file = path.join(directory, "key.pub")
    writeFileSync(file, `${key}\n`)
    return execFileSync("ssh-keygen", ["-lf", file], {
      encoding: "utf8",
    }).split(" ")[1]
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

// Two real, distinct ED25519 keys standing for what firstmate-vm's list already allows.
const laptop =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop"
const vm =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFi7cuY6LxZlmuPeCGgrCqDjU2tqXRKjTeqf1k6EM5xY vm"

const apiHolding = (list: string) =>
  ({ get: jest.fn().mockResolvedValue(list) }) as any

describe("the Mac's key list", () => {
  it("holds the key the captain named, by fingerprint", async () => {
    const keys = await readKeys(apiHolding(`${laptop}\n`), undefined)
    expect(keys.map(fingerprintOf)).toContain(firstmateFingerprint)
  })

  it("keeps every key already on firstmate-vm's list, in order, with the new key last", async () => {
    const keys = await readKeys(apiHolding(`${laptop}\n${vm}\n`), undefined)
    expect(keys.slice(0, 2)).toEqual([laptop, vm])
    expect(keys).toHaveLength(3)
    expect(fingerprintOf(keys[2])).toBe(firstmateFingerprint)
  })

  it("lists the key once when the old list already holds it", async () => {
    const [firstmateKey] = (
      await readKeys(apiHolding(`${laptop}\n`), undefined)
    ).slice(-1)
    const keys = await readKeys(
      apiHolding(`${firstmateKey}\n${laptop}\n`),
      undefined,
    )
    expect(
      keys.map(fingerprintOf).filter((f) => f === firstmateFingerprint),
    ).toHaveLength(1)
    expect(keys).toContain(laptop)
  })

  it("adds the key to a list given as a file too", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "mac-runner-keys-"))
    try {
      const file = path.join(directory, "keys")
      writeFileSync(file, `${vm}\n`)
      const keys = await readKeys(apiHolding("unused"), file)
      expect(keys.map(fingerprintOf)).toContain(firstmateFingerprint)
      expect(keys).toContain(vm)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
