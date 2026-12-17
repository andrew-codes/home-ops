import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import fs from "fs"
import os from "os"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const KEY = "tskey-auth-kTestNotReal-abcdef"
const values: Record<string, string> = {
  "tailscale/ip": "192.0.2.17",
  "tailscale/auth-key": KEY,
  "tailscale/subnet-routes": "10.0.0.0/8,192.168.1.0/24",
}
const configurationApi = {
  get: async (name: string) => {
    if (!(name in values)) {
      throw new Error(`unexpected read of ${name}`)
    }
    return values[name]
  },
} as unknown as ConfigurationApi<Configuration>

// A stand-in ansible-playbook for the real runPlaybook. Each call records its
// arguments, the key in its environment and the files that exist beside it.
const ANSIBLE_PLAYBOOK = `#!/bin/sh
call="$RECORD/$(ls "$RECORD" | grep -c argv)"
printf '%s\\n' "$@" > "$call.argv"
printf '%s' "$TAILSCALE_AUTH_KEY" > "$call.key"
ls -A "$TMPDIR" > "$call.files"
exit "$EXIT_CODE"
`

describe("deploy", () => {
  let directory: string
  const environment = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tailscale-deploy-"))
    for (const name of ["bin", "record", "tmp"]) {
      fs.mkdirSync(path.join(directory, name))
    }
    fs.writeFileSync(
      path.join(directory, "bin", "ansible-playbook"),
      ANSIBLE_PLAYBOOK,
      { mode: 0o755 },
    )
    process.env.PATH = `${path.join(directory, "bin")}:${environment.PATH}`
    process.env.TMPDIR = path.join(directory, "tmp")
    process.env.RECORD = path.join(directory, "record")
  })

  afterEach(() => {
    process.env.PATH = environment.PATH
    if (environment.TMPDIR === undefined) {
      delete process.env.TMPDIR
    } else {
      process.env.TMPDIR = environment.TMPDIR
    }
    delete process.env.RECORD
    delete process.env.EXIT_CODE
    delete process.env.TAILSCALE_AUTH_KEY
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const record = (name: string) =>
    fs.readFileSync(path.join(directory, "record", name), "utf8")

  // The goal this holds: provisioning never puts the auth key on a command line or in
  // a file. Ansible is the only program that gets it, whether the join works or not.
  it.each([
    { exitCode: "0", keys: [KEY, ""] },
    { exitCode: "3", keys: [KEY] },
  ])(
    "gives the tailscale/auth-key value to the join's Ansible run only, in its environment (exit code $exitCode)",
    async ({ exitCode, keys }) => {
      process.env.EXIT_CODE = exitCode

      const failed = await deploy(configurationApi).then(
        () => false,
        () => true,
      )

      expect(failed).toBe(exitCode !== "0")
      const recorded = (kind: string) =>
        fs
          .readdirSync(path.join(directory, "record"))
          .filter((name) => name.endsWith(kind))
          .sort()
          .map(record)
      expect(record("0.argv")).toMatch(/src\/deployment\/index\.yml$/m)
      expect(recorded(".key")).toEqual(keys)
      expect(recorded(".argv").join("\n")).not.toContain(KEY)
      expect(recorded(".files").join("")).toBe("")
      expect(process.env.TAILSCALE_AUTH_KEY).toBeUndefined()
    },
  )
})
