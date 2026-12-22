import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import healthy from "./fixtures/healthy-readings.json"

type Reading = { out: string; rc?: number }

const playbook = path.join(__dirname, "..", "..", "src", "deployment", "verify.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

// The play reads the Mac through shell commands. Here each command prints a recorded reading
// instead, so the play's own PASS and FAIL logic runs on realistic output without a Mac.
const verify = (readings: Record<string, Reading>) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-runner-verify-"))
  try {
    const probes = Object.fromEntries(
      Object.entries(readings).map(([name, { out, rc = 0 }]) => [
        name,
        `printf '%s' '${out.replace(/'/g, `'\\''`)}'; exit ${rc}`,
      ]),
    )
    const vars = path.join(directory, "vars.json")
    writeFileSync(
      vars,
      JSON.stringify({
        probes,
        admin_username: "andrew",
        admin_ssh_public_keys: [
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOPERATORKEYONEXXXXXXXXXXXXXXXXXXXXXXXXXXXX firstmate",
        ],
      }),
    )
    const run = spawnSync(
      "ansible-playbook",
      ["--connection", "local", "--inventory", "localhost,", "--extra-vars", `@${vars}`, playbook],
      { encoding: "utf8", env: { ...process.env, ANSIBLE_NOCOLOR: "1", ANSIBLE_FORCE_COLOR: "0" } },
    )
    const lines = [...run.stdout.matchAll(/"msg": "(PASS|FAIL) - ([^"]*)"/g)].map(
      (match) => ({ verdict: match[1], name: match[2].replace(/\\"/g, '"') }),
    )
    return { status: run.status, lines, output: run.stdout + run.stderr }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

jest.setTimeout(180_000)

const readings = healthy as Record<string, Reading>
const failing = (lines: { verdict: string; name: string }[]) =>
  lines.filter((line) => line.verdict === "FAIL").map((line) => line.name)

// Intent: the captain's "Done when verify prints PASS for every item". The ansible suite is
// skipped on a computer without ansible-playbook, which the project's CI image may be.
const suite = hasAnsible ? describe : describe.skip
suite("verify.yml", () => {
  it("prints PASS for every item on a healthy Mac and exits 0", () => {
    const { status, lines, output } = verify(readings)
    expect({ status, failing: failing(lines), output: status === 0 ? "" : output }).toEqual({
      status: 0,
      failing: [],
      output: "",
    })
    expect(lines.length).toBeGreaterThanOrEqual(25)
  })

  // Intent: "no sleep" and "restart after a power cut".
  it("fails the sleep item when the Mac sleeps after ten minutes", () => {
    const power = readings.power.out.replace(/ sleep {16}0 \(sleep prevented by powerd\)/, " sleep                10")
    const { status, lines } = verify({ ...readings, power: { out: power } })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["the Mac never sleeps and restarts after a power cut"])
  })

  // Intent: "key-only SSH".
  it("fails the SSH item when passwords are still accepted", () => {
    const { status, lines } = verify({
      ...readings,
      password_ssh: { out: "permitrootlogin no\npasswordauthentication yes\nkbdinteractiveauthentication no\n" },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["SSH takes keys only (no password, no keyboard-interactive, no root)"])
  })

  // Intent: the CI user "cannot read andrew's private folders or keychain".
  it("fails when the CI user can read the admin's keychains", () => {
    const { status, lines } = verify({
      ...readings,
      ci_reads_keychains: { out: "login.keychain-db\n", rc: 0 },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([
      "backroom-ci cannot read andrew's SSH keys, keychains or documents",
    ])
  })

  // Intent: the CI user is "a separate standard (non-admin) macOS user".
  it("fails when the CI user is in the admin group", () => {
    const { status, lines } = verify({
      ...readings,
      ci_exists: { out: "staff everyone localaccounts admin\n" },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["backroom-ci is a standard user (not an administrator)"])
  })

  // Intent: "one sudoers file that BACK-23 removes later".
  it("fails when a second sudoers file exists", () => {
    const { status, lines } = verify({
      ...readings,
      sudoers_files: { out: "90-mac-runner-admin\n91-extra\n" },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([
      "exactly one sudoers file (90-mac-runner-admin), owned by root and read-only",
    ])
  })

  // Intent: the captain's Screen Sharing request.
  it("fails when nothing answers on the Screen Sharing port", () => {
    const { status, lines } = verify({ ...readings, screen_port: { out: "" } })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["Screen Sharing answers on port 5900"])
  })
})
