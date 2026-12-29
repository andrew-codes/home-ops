import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import deploy from "../deploy"

// HOO-1144: "a stop and cancel path for the node watchdog". A deploy the watchdog cancels saves no
// snapshot, as a failed one does.

jest.mock("@ha/ansible", () => ({
  ensureCollection: jest.fn(),
  runPlaybook: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// Documentation addresses, standing in for the node's.
const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.42",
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
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-watch-"))
  process.env.PATH = `${dir}:${PATH}`
  // ssh whose session with the node ends once the setup has begun.
  fs.writeFileSync(path.join(dir, "ssh"), "#!/bin/sh\necho ok\nsleep 1\n", {
    mode: 0o755,
  })
})
afterEach(() => {
  process.env.PATH = PATH
  fs.rmSync(dir, { recursive: true, force: true })
})

it("cancels deploy.yml and saves no snapshot", async () => {
  const played: string[] = []
  jest.mocked(runPlaybook).mockImplementation(async (...call) => {
    played.push(path.basename(call[0]))
    const signal = call[5]?.signal
    if (path.basename(call[0]) !== "deploy.yml") return
    // As runPlaybook does: the play runs until its signal aborts.
    await new Promise<void>((resolve, reject) => {
      if (!signal) return resolve()
      signal.addEventListener("abort", () => reject(signal.reason))
    })
  })

  await expect(
    deploy(configurationApi, undefined, { watchdog: true }),
  ).rejects.toThrow("The watchdog cancelled the setup")

  expect(played).toEqual(["hold.yml", "start.yml", "deploy.yml", "command.yml"])
}, 30_000)
