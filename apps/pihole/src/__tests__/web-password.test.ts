import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import {
  answersTheQuestion,
  standInHostKey,
} from "@ha/ssh-public-keys/test-support/host-keys"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, stringify } from "yaml"
import deploy from "../../scripts/deploy"

jest.mock("../../scripts/deploy-observability", () => ({
  __esModule: true,
  default: async () => {},
}))
jest.mock("@ha/logger", () => ({ logger: { info: () => {} } }))

const { runPlaybook } = jest.requireActual("@ha/ansible")

const SEED = 0x1368

// mulberry32: the same seed gives the same cases on every computer.
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// What a shell, Ansible's templates, JSON or YAML could read as something else, and
// text outside ASCII.
const parts = [
  ..."abcXYZ0189",
  ..."'\"\\$`!*?[]{}()<>|&;~#%^=-+,.:/@_ ",
  ..."\t\n\r\u0001\u001b\u007f",
  ..."éßЁ日本\u0301\u2028🔑",
  "{{ 7*7 }}",
  "{% raw %}",
  "{#",
  "$(id)",
  "${HOME}",
  "\\n",
  "!unsafe ",
]

/** Different passwords: two plain ones, the known hard ones, then generated ones. */
const passwords = (count: number): string[] => {
  const random = generator(SEED)
  const below = (limit: number) => Math.floor(random() * limit)
  const all = new Set([
    "plain-password-1",
    "plain-password-2",
    "",
    "ends with a line end\n",
    "ends with three\n\n\n",
    "\n",
    ".",
    "ends with a dot.",
    "-n",
    "true",
    "0123",
    "1e3",
    "null",
    "[1, 2]",
    '{"a": 1}',
    "it's",
    "x".repeat(4096),
  ])
  while (all.size < count) {
    const length = 1 + below(below(4) === 0 ? 64 : 12)
    all.add(
      Array.from({ length }, () => parts[below(parts.length)]).join("") +
        "\n".repeat(below(4) === 0 ? below(4) : 0),
    )
  }
  return [...all]
}

// The rule: whatever the web password is, a deploy gives `pihole setpassword` exactly
// that password, and no command line on the way there depends on it. The passwords are
// any text a command can take as an argument, so none holds a NUL character.
describe("the web password", () => {
  let directory: string
  const searchPath = process.env.PATH

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "web-password-"))
    fs.mkdirSync(path.join(directory, "bin"))
    fs.mkdirSync(path.join(directory, "record"))
    process.env.PATH = `${path.join(directory, "bin")}:${searchPath}`
    process.env.RECORD = path.join(directory, "record")
  })

  afterEach(() => {
    process.env.PATH = searchPath
    for (const name of ["RECORD", "ANSIBLE_HOME", "ANSIBLE_FORKS"]) {
      delete process.env[name]
    }
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const program = (name: string, lines: string) =>
    fs.writeFileSync(
      path.join(directory, "bin", name),
      `#!/bin/sh\n${lines}\n`,
      { mode: 0o755 },
    )
  const record = (name: string) =>
    fs.readFileSync(path.join(directory, "record", name), "utf8")

  /** Runs the play's own task for each password, each on a host of its own. */
  const setPasswords = async (sent: string[]) => {
    const deployment = path.join(__dirname, "..", "deployment")
    const task = parse(
      fs.readFileSync(path.join(deployment, "ftl-settings.yml"), "utf8"),
    ).find(({ name }: { name: string }) => name === "Set password")
    const playbook = path.join(directory, "play.yml")
    fs.writeFileSync(
      playbook,
      stringify([
        {
          hosts: "all",
          connection: "local",
          gather_facts: false,
          vars_files: [path.join(deployment, "vars.yml")],
          tasks: [task],
        },
      ]),
    )
    process.env.ANSIBLE_HOME = path.join(directory, "ansible-home")
    process.env.ANSIBLE_FORKS = "16"
    await runPlaybook(
      playbook,
      { playChecks: sent.map((_, index) => `password-${index}`) },
      {
        pihole_password:
          "{{ passwords[ansible_play_hosts_all.index(inventory_hostname)] }}",
        pihole_password_wrong: true,
        pihole_dns_records_only: false,
      },
      undefined,
      { passwords: sent },
      { quiet: true },
    )
  }

  it("reaches a stand-in ansible-playbook unchanged, and its arguments are the same for every password", async () => {
    program("ssh", `${answersTheQuestion}\nexit 255`)
    program(
      "ansible-playbook",
      `printf '%s\\n' "$@" > "$RECORD/arguments"
printf '%s' "$HA_ANSIBLE_SECRET_VARS" > "$RECORD/secrets"`,
    )
    const values: Record<string, string> = {
      "pihole/ip": "192.0.2.2",
      "pihole2/ip": "192.0.2.3",
      "pihole/ssh-host-key": standInHostKey("pihole"),
      "pihole2/ssh-host-key": standInHostKey("pihole2"),
      "unifi/ip": "192.0.2.1",
      "tailscale/subnet-routes": "198.51.100.0/24",
      "home-gateway/ip": "100.64.0.10",
    }
    let first: string | undefined

    for (const password of passwords(60)) {
      await deploy({
        get: async (key: string) =>
          key === "pihole/password" ? password : values[key],
      } as any)

      // The folder with the saved host keys has another name in each run.
      const given = record("arguments").replace(/ssh-pin-\w+/g, "ssh-pin")
      first ??= given
      expect(given).toMatch(/src\/deployment\/index\.yml$/m)
      expect(given).toBe(first)
      expect(record("secrets")).toBe(
        JSON.stringify({ pihole_password: password }),
      )
    }
  }, 60_000)

  // Here a host is this computer, so the command line that Ansible would hand to ssh is
  // the shell's own, above the play's command. No ssh runs.
  needsAnsible(it)(
    "reaches `pihole setpassword` unchanged, and the command lines above it are the same for every password",
    async () => {
      program(
        "pihole",
        `file=$(mktemp "$RECORD/XXXXXXXXXX")
printf '%s' "$1 $2" > "$file"
pid=$PPID
while above=$(ps -ww -o args= -p "$pid"); do
  case "$above" in *ansible-playbook*) break ;; esac
  printf '%s\\n' "$above" >> "$file.above"
  pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
done`,
      )
      const sent = passwords(150)

      await setPasswords(sent)

      const names = fs.readdirSync(path.join(directory, "record"))
      const given = names.filter((name) => !name.endsWith(".above"))
      expect(given.map(record).sort()).toEqual(
        sent.map((password) => `setpassword ${password}`).sort(),
      )
      const above = new Set(given.map((name) => record(`${name}.above`)))
      expect([...above]).toEqual([expect.stringContaining("python3")])
    },
    120_000,
  )

  needsAnsible(it)(
    "is not set when it cannot be read to its end",
    async () => {
      program("cat", 'touch "$RECORD/read"\nprintf part\nexit 1')
      program("pihole", 'touch "$RECORD/called"')

      await expect(setPasswords(["the-whole-password"])).rejects.toThrow()

      expect(fs.readdirSync(path.join(directory, "record"))).toEqual(["read"])
    },
    60_000,
  )
})
