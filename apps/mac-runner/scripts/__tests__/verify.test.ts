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

// Typed from the captain's list of what the Mac must be, so a deleted check shows up here.
const expectedItems = [
  "andrew has passwordless sudo",
  "one sudoers file of this deploy (90-mac-runner-admin), owned by root and read-only, and no other sudoers file sets any policy but environment variables to keep",
  "SSH takes keys only (no password, no keyboard-interactive, no root)",
  "Remote Login is on",
  "authorized_keys holds the operator's keys, and no other",
  "the names are Mac runner and mac-runner",
  "the Mac never sleeps and restarts after a power cut",
  "FileVault is off",
  "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
  "the Xcode command line tools are installed and compile",
  "/Users/andrew is closed to other accounts (mode 700)",
  "Homebrew is installed",
  "devtools is applied",
  "Infinitary is installed and its signature holds (not joined to a first mate)",
  "backroom-ci is a standard user (not an administrator)",
  "backroom-ci is hidden from the login window and cannot use SSH",
  "only andrew may use SSH",
  "/Users/backroom-ci is private to backroom-ci",
  "backroom-ci cannot read andrew's SSH keys, keychains or documents",
  "backroom-ci has no sudo rights",
  "Homebrew's CI tools are installed (Brewfile satisfied)",
  "backroom-ci runs Go",
  "backroom-ci runs Packer",
  "backroom-ci runs QEMU",
  "backroom-ci runs xz",
  "backroom-ci runs swtpm",
  "backroom-ci runs the GitHub Actions runner 2.339.1",
  "Screen Sharing answers on port 5900",
  "only andrew may share the screen",
]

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
    expect(lines.map((line) => line.name)).toEqual(expectedItems)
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

  // Intent: devtools' nix-darwin writes its own sudoers file on the real Mac; it is not a second file of this deploy.
  it("passes with the sudoers file nix-darwin adds", () => {
    const { lines } = verify({ ...readings, sudoers_files: { out: "10-nix-darwin-extra-config\n90-mac-runner-admin\n" } })
    expect(failing(lines)).toEqual([])
  })

  // Intent: "one sudoers file that BACK-23 removes later": removing it must end passwordless sudo, so
  // the file nix-darwin owns may hold only environment-variable settings. Any other policy (a grant, or
  // Defaults that switch authentication off) and an unreadable file cannot be judged and fail.
  it("fails when the nix-darwin file sets other policy or cannot be read", () => {
    const row = "one sudoers file of this deploy (90-mac-runner-admin), owned by root and read-only, and no other sudoers file sets any policy but environment variables to keep"
    const files = { out: "10-nix-darwin-extra-config\n90-mac-runner-admin\n" }
    const check = (foreign: { out: string; rc?: number }) => failing(verify({ ...readings, sudoers_files: files, sudoers_foreign_text: foreign }).lines)
    expect(check({ out: "%admin ALL=(ALL) nopasswd: ALL\n" })).toEqual([row])
    expect(check({ out: "Defaults:andrew !authenticate\n" })).toEqual([row])
    expect(check({ out: "Defaults !authenticate\n" })).toEqual([row])
    expect(check({ out: "#includedir /etc/sudoers.d/other\n" })).toEqual([row])
    expect(check({ out: "@includedir /tmp/x\n" })).toEqual([row])
    expect(check({ out: "", rc: 1 })).toEqual([row])
    expect(check({ out: '# written by nix-darwin\n\nDefaults env_keep += "NIX_SSL_CERT_FILE"\n' })).toEqual([])
  })

  // Intent: the Mac's sshd prints its keys in mixed case; the real reading must be judged as it is.
  it("reads sshd's mixed-case keys, and still fails when a password is allowed", () => {
    const mixed = (password: string) => `PermitRootLogin no\nPasswordAuthentication ${password}\nKbdInteractiveAuthentication no\n`
    expect(failing(verify({ ...readings, password_ssh: { out: mixed("no") } }).lines)).toEqual([])
    expect(failing(verify({ ...readings, password_ssh: { out: mixed("yes") } }).lines)).toEqual([
      "SSH takes keys only (no password, no keyboard-interactive, no root)",
    ])
  })

  // Intent: "one sudoers file that BACK-23 removes later".
  it("fails when a second sudoers file exists", () => {
    const { status, lines } = verify({
      ...readings,
      sudoers_files: { out: "90-mac-runner-admin\n91-extra\n" },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([
      "one sudoers file of this deploy (90-mac-runner-admin), owned by root and read-only, and no other sudoers file sets any policy but environment variables to keep",
    ])
  })

  // Intent: the captain's Screen Sharing request.
  it("fails when nothing answers on the Screen Sharing port", () => {
    const { status, lines } = verify({ ...readings, screen_port: { out: "" } })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["Screen Sharing answers on port 5900"])
  })

  // Intent: "verify prints PASS for every item": a skipped devtools or an unreadable access list is no PASS.
  it("fails when devtools is not applied", () => {
    const { lines } = verify({ ...readings, devtools: { out: "", rc: 1 }, infinitary: { out: "", rc: 1 } })
    expect(failing(lines)).toEqual([
      "devtools is applied",
      "Infinitary is installed and its signature holds (not joined to a first mate)",
    ])
  })

  it("fails when the SSH access list does not exist, so every account may sign in", () => {
    const { lines } = verify({ ...readings, ssh_group: { out: "", rc: 56 } })
    expect(failing(lines)).toEqual(["only andrew may use SSH"])
  })

  it("fails when another account or a nested group is in the SSH access list", () => {
    const another = verify({ ...readings, ssh_group: { out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59 UUID-OF-guest\nGroupMembership: andrew guest\n" } })
    expect(failing(another.lines)).toEqual(["only andrew may use SSH"])
    const nested = verify({
      ...readings,
      ssh_group: { out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59\nGroupMembership: andrew\nNestedGroups: ABCDEF01-2345-6789-ABCD-EF0123456780\n" },
    })
    expect(failing(nested.lines)).toEqual(["only andrew may use SSH"])
  })

  // Intent: both access lists restrict sign-in to the admin, also against a user kept only as a UUID,
  // which the member names do not show, and a member on a wrapped line of a long list.
  it("fails when an account is in the member UUID list only, or on a wrapped line", () => {
    const admin = "6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59"
    const hidden = verify({ ...readings, ssh_group: { out: `GroupMembers: ${admin} 11111111-2222-3333-4444-555555555555\nGroupMembership: andrew\n` } })
    expect(failing(hidden.lines)).toEqual(["only andrew may use SSH"])
    const wrapped = verify({ ...readings, screen_group: { out: `GroupMembers: ${admin}\nGroupMembership: andrew\n guest\n` } })
    expect(failing(wrapped.lines)).toEqual(["only andrew may share the screen"])
    const noUuid = verify({ ...readings, ssh_group: { out: "GroupMembership: andrew\n" } })
    expect(failing(noUuid.lines)).toEqual(["only andrew may use SSH"])
  })

  it("fails when the Screen Sharing list cannot be read or holds a nested group", () => {
    expect(failing(verify({ ...readings, screen_group: { out: "", rc: 56 } }).lines)).toEqual([
      "only andrew may share the screen",
    ])
    const nested = verify({
      ...readings,
      screen_group: { out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59\nGroupMembership: andrew\nNestedGroups: ABCDEF01-2345-6789-ABCD-EF0123456780\n" },
    })
    expect(failing(nested.lines)).toEqual(["only andrew may share the screen"])
  })

  it("fails when the runner's entry points are missing", () => {
    expect(failing(verify({ ...readings, ci_runner: { out: "", rc: 1 } }).lines)).toEqual([
      "backroom-ci runs the GitHub Actions runner 2.339.1",
    ])
  })

  // Intent: an unfinished update cannot count as ready.
  it("fails while an install of this boot waits for its restart", () => {
    const boot = "{ sec = 1790000000, usec = 123456 } Mon Sep 21 10:13:20 2026\n"
    const { lines } = verify({ ...readings, update_marker: { out: boot }, macos_pending: { out: "Software Update Tool\n\nFinding available software\nNo new software available.\n" } })
    expect(failing(lines)).toEqual(["macOS is 27, no 27 update is waiting and no install is waiting for its restart"])
  })

  it("fails when the update marker exists but cannot be read", () => {
    const { lines } = verify({ ...readings, update_marker: { out: "", rc: 1 } })
    expect(failing(lines)).toEqual(["macOS is 27, no 27 update is waiting and no install is waiting for its restart"])
  })

  it("fails when another runner version than the pinned one answers", () => {
    expect(failing(verify({ ...readings, ci_runner: { out: "2.339.10\n" } }).lines)).toEqual([
      "backroom-ci runs the GitHub Actions runner 2.339.1",
    ])
  })

  it("fails when the CI user may share the screen through a nested group", () => {
    const { lines } = verify({
      ...readings,
      ci_screen_member: { out: "yes backroom-ci is a member of com.apple.access_screensharing\n" },
    })
    expect(failing(lines)).toEqual(["only andrew may share the screen"])
  })

  it("fails when the update list cannot be read, and when a macOS 27 update is pending", () => {
    expect(failing(verify({ ...readings, macos_pending: { out: "", rc: 1 } }).lines)).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
    // A listing whose entry names no version is not read as "nothing pending".
    const unreadable = "Software Update found the following new or updated software:\n* Label: macOS Tahoe 27.4-27E100\n\tTitle: macOS\n"
    expect(failing(verify({ ...readings, macos_pending: { out: unreadable } }).lines)).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
    const pending = [
      "Software Update Tool",
      "",
      "Software Update found the following new or updated software:",
      "* Label: macOS Tahoe 27.4-27E100",
      "\tTitle: macOS Tahoe 27.4, Version: 27.4, Size: 5000000KiB, Recommended: YES, Action: restart,",
      "",
    ].join("\n")
    expect(failing(verify({ ...readings, macos_pending: { out: pending } }).lines)).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
  })
})
