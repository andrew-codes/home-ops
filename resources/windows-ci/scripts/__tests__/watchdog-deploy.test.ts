import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  answersTheQuestion,
  standInHostKey,
} from "@ha/ssh-public-keys/test-support/host-keys"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import deploy from "../deploy"

// HOO-1144: "a stop and cancel path for the node watchdog". A deploy the watchdog cancels saves no
// snapshot, as a failed one does. runPlaybook is the real one; ansible-playbook and ssh are stand-ins.

jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// Documentation addresses, standing in for the node's.
const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.42",
  "pve-node-2/ssh-host-key": standInHostKey("pve-node-2"),
}
const configurationApi = {
  get: async (name: string) => {
    if (name === "windows-ci-firstmate-ssh/public key") {
      throw new Error(
        `[ERROR] "windows-ci-firstmate-ssh" isn't an item in the "home-ops" vault.`,
      )
    }
    return values[name]
  },
} as unknown as ConfigurationApi<Configuration>

const PATH = process.env.PATH
let dir: string
const file = (name: string) => path.join(dir, name)
const program = (name: string, script: string) =>
  fs.writeFileSync(file(name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-watch-"))
  process.env.PATH = `${dir}:${PATH}`
  program(
    "ansible-galaxy",
    `echo '{"/collections": {"ansible.windows": {"version": "3.0.0"}}}'`,
  )
  // Records each play. The one named by HANG runs until it is stopped. At the shutdown it says
  // whether the session with the node still runs.
  program(
    "ansible-playbook",
    [
      'for last; do :; done; name=$(basename "$last")',
      `echo "$name" >>"${file("played")}"`,
      'if [ "$name" = "$HANG" ]; then exec sleep 60; fi',
      `if [ "$name" = shutdown.yml ]; then sleep 1; if kill -0 "$(cat "${file("ssh.pid")}")" 2>/dev/null; then echo watched >"${file("watched")}"; fi; fi`,
    ].join("\n"),
  )
})
afterEach(() => {
  process.env.PATH = PATH
  delete process.env.HANG
  fs.rmSync(dir, { recursive: true, force: true })
})

const played = () => fs.readFileSync(file("played"), "utf8").trim().split("\n")

it.each(["start.yml", "deploy.yml"])(
  "cancels %s and saves no snapshot when the session with the node ends",
  async (hanging) => {
    process.env.HANG = hanging
    program("ssh", `${answersTheQuestion}\necho ok\nsleep 1`)

    await expect(
      deploy(configurationApi, undefined, { watchdog: true }),
    ).rejects.toThrow("The watchdog cancelled the setup")

    const plays = ["hold.yml", "start.yml", "deploy.yml"]
    expect(played()).toEqual([
      ...plays.slice(0, plays.indexOf(hanging) + 1),
      "command.yml",
    ])
  },
  30_000,
)

it("stops watching before the planned shutdown", async () => {
  program(
    "ssh",
    `${answersTheQuestion}\necho $$ >"${file("ssh.pid")}"\nprintf '%s\\n' "$@" >"${file("ssh.args")}"\nwhile :; do echo ok; sleep 1; done`,
  )

  await deploy(configurationApi, undefined, { watchdog: true })

  expect(played()).toEqual([
    "hold.yml",
    "start.yml",
    "deploy.yml",
    "shutdown.yml",
    "snapshot.yml",
    "command.yml",
  ])
  expect(fs.existsSync(file("watched"))).toBe(false)
  // The captain: "Give deploy three hours". A watch that ended first would cancel a healthy setup.
  const jobs = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
      "utf8",
    ),
  )
  const [, watchSeconds] = /timeout (\d+) sh -c/.exec(
    fs.readFileSync(file("ssh.args"), "utf8"),
  )!
  expect(Number(watchSeconds)).toBeGreaterThanOrEqual(
    jobs["windows-ci:deploy"].timeoutSeconds,
  )
}, 30_000)
