import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { withHost } from "../host"

// Two real, distinct ED25519 keys: the operator's, and the one a reviewed job has in its agent.
const operator =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop"
const jobKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFi7cuY6LxZlmuPeCGgrCqDjU2tqXRKjTeqf1k6EM5xY"
const values: Record<string, string> = {
  "mac-mini/ip": "192.0.2.60",
  "mac-mini/username": "operator",
  "firstmate-vm/public": `${operator}\n`,
}
// A missing item fails with op's words.
const configurationApi = {
  get: async (name: string) => {
    if (values[name] === undefined)
      throw new Error(
        `[ERROR] "${name.split("/")[0]}" isn't an item in the "home-ops" vault.`,
      )
    return values[name]
  },
} as any

// An ssh that logs in nowhere. It records each connection's arguments and the public key it offers.
const standInSsh = (dir: string) => `#!/bin/sh
[ "$1" = "-G" ] && exit 0
for word in "$@"; do
  case "$word" in IdentityFile=*) cat "\${word#IdentityFile=}" >> '${dir}/offered' ;; esac
done
echo "$*" >> '${dir}/connections'
exit 255
`

const saved = { ...process.env }
let dir: string
let home: string

// Jest gives a test a copy of the environment, which the real homedir() does not read.
jest.mock("node:os", () => ({
  ...jest.requireActual("node:os"),
  homedir: () => process.env.HOME,
}))

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "mac-mini-job-login-"))
  home = path.join(dir, "home")
  mkdirSync(path.join(home, ".ssh"), { recursive: true })
  writeFileSync(path.join(dir, "ssh"), standInSsh(dir), { mode: 0o755 })
  process.env.PATH = `${dir}:${saved.PATH}`
  process.env.HOME = home
})

afterEach(() => {
  for (const name of [
    "PATH",
    "HOME",
    "HOME_OPS_KNOWN_HOSTS",
    "HOME_OPS_IDENTITY",
  ]) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  rmSync(dir, { recursive: true, force: true })
})

const lines = (name: string) =>
  readFileSync(path.join(dir, name), "utf8").trim().split("\n")

// HOO-1197: "the Mac target hardcodes HOME/.ssh/mac-mini-<ip>.known_hosts ... while the launcher writes a
// pinned known_hosts beside its empty job home, so the targets must accept that file", without "weakening
// an SSH check". The full deploy and verify learn a host key they do not have; a job never may.
test.each([true, false])(
  "a reviewed job checks the host key it was given and offers its own key alone, known host only: %s",
  async (knownHostOnly) => {
    const knownHosts = path.join(dir, "known_hosts")
    const pinned = `192.0.2.60 ${jobKey}\n`
    writeFileSync(knownHosts, pinned)
    writeFileSync(path.join(dir, "identity.pub"), `${jobKey}\n`)
    process.env.HOME_OPS_KNOWN_HOSTS = knownHosts
    process.env.HOME_OPS_IDENTITY = path.join(dir, "identity.pub")

    await expect(
      withHost(configurationApi, {}, async () => undefined, { knownHostOnly }),
    ).rejects.toThrow(`already verified server key in ${knownHosts}`)

    const connections = lines("connections")
    for (const connection of connections) {
      expect(connection).toContain(`UserKnownHostsFile=${knownHosts} `)
      expect(connection).toContain("StrictHostKeyChecking=yes")
      expect(connection).toContain("GlobalKnownHostsFile=/dev/null")
      expect(connection).toContain("operator@192.0.2.60")
    }
    expect(new Set(lines("offered"))).toEqual(new Set([jobKey]))
    expect(readFileSync(knownHosts, "utf8")).toBe(pinned)
    expect(
      existsSync(path.join(home, ".ssh/mac-mini-192.0.2.60.known_hosts")),
    ).toBe(false)
  },
)

// "Keep the captain's own Mac runs working": without a job, the account's own file and the operator keys.
test("a run that is no reviewed job keeps to the account's own host key file and the operator keys", async () => {
  const own = path.join(home, ".ssh/mac-mini-192.0.2.60.known_hosts")
  writeFileSync(own, `192.0.2.60 ${jobKey}\n`)

  await expect(
    withHost(configurationApi, {}, async () => undefined, {
      knownHostOnly: true,
    }),
  ).rejects.toThrow(`already verified server key in ${own}`)

  for (const connection of lines("connections"))
    expect(connection).toContain(`UserKnownHostsFile=${own} `)
  expect(lines("offered")[0]).toBe(operator)
})
