import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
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
  "tailscale/ssh-host-key": standInHostKey("tailscale"),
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
// arguments, the key in its environment and what the variables files it is given hold.
const ANSIBLE_PLAYBOOK = `#!/bin/sh
call="$RECORD/$(ls "$RECORD" | grep -c argv)"
printf '%s\\n' "$@" > "$call.argv"
printf '%s' "$TAILSCALE_AUTH_KEY" > "$call.key"
for arg in "$@"; do
  case "$arg" in @*) cat "\${arg#@}" ;; esac
done > "$call.files"
exit "$EXIT_CODE"
`

describe("deploy", () => {
  let directory: string
  const searchPath = process.env.PATH

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tailscale-deploy-"))
    for (const name of ["bin", "record"]) {
      fs.mkdirSync(path.join(directory, name))
    }
    fs.writeFileSync(
      path.join(directory, "bin", "ansible-playbook"),
      ANSIBLE_PLAYBOOK,
      { mode: 0o755 },
    )
    // The question for the host key, which the real ssh would send to the test's address.
    fs.writeFileSync(
      path.join(directory, "bin", "ssh"),
      "#!/bin/sh\nexit 255\n",
      {
        mode: 0o755,
      },
    )
    process.env.PATH = `${path.join(directory, "bin")}:${searchPath}`
    process.env.RECORD = path.join(directory, "record")
  })

  afterEach(() => {
    process.env.PATH = searchPath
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
