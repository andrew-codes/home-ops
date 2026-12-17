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

// A stand-in ansible-playbook for the real runPlaybook: one file per call with its
// arguments, and a copy of each variables file they name.
const ANSIBLE_PLAYBOOK = `#!/bin/sh
call="$RECORD/$(ls "$RECORD" | grep -c argv)"
printf '%s\\n' "$@" > "$call.argv"
for arg in "$@"; do
  case "$arg" in @*) cat "\${arg#@}" > "$call.vars" ;; esac
done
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
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const record = (name: string) =>
    fs.readFileSync(path.join(directory, "record", name), "utf8")

  // The goal this holds: provisioning never puts the auth key on a command line or
  // leaves it in a file.
  it("gives Ansible the tailscale/auth-key value in a private file and never as an argument", async () => {
    await deploy(configurationApi)

    expect(JSON.parse(record("0.vars"))).toEqual({ authKey: KEY })
    const commandLines = fs
      .readdirSync(path.join(directory, "record"))
      .filter((name) => name.endsWith(".argv"))
      .map(record)
    expect(commandLines[0]).toMatch(/src\/deployment\/index\.yml$/m)
    expect(commandLines.join("\n")).not.toContain(KEY)
    expect(fs.readdirSync(path.join(directory, "tmp"))).toEqual([])
  })
})
