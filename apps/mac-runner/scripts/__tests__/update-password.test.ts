import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const play = path.join(__dirname, "fixtures", "update-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

// A canary stands for the admin password: it is as long and as odd as one, and nothing else ever contains it.
const canary = "Kc9!canary-4f1d/7Qz+only-for-the-test"

// What `softwareupdate` prints for a pending macOS 27 update and for none (read from a Mac).
const pendingListing = [
  "Software Update Tool",
  "",
  "Finding available software",
  "Software Update found the following new or updated software:",
  "* Label: macOS Tahoe 27.4-27E100",
  "\tTitle: macOS Tahoe 27.4, Version: 27.4, Size: 5000000KiB, Recommended: YES, Action: restart,",
  "",
].join("\n")

type Mode = "installs" | "install-fails" | "install-hangs" | "listing-fails" | "nothing-pending"

// A softwareupdate that behaves like the real one where it matters here: it takes the password on
// stdin, keeps its arguments, and a successful install "restarts" the Mac by moving the boot time.
const stub = (directory: string, mode: Mode) => {
  const bin = path.join(directory, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(directory, "boot"), "1000\n")
  writeFileSync(path.join(directory, "pending.txt"), mode === "nothing-pending" ? "Software Update Tool\n\nFinding available software\nNo new software available.\n" : pendingListing)
  writeFileSync(
    path.join(bin, "softwareupdate"),
    `#!/bin/sh
d=${JSON.stringify(directory)}
case "$1" in
  -l)
    ${mode === "listing-fails" ? 'echo "Software Update Tool: could not reach the update server"; exit 1' : 'cat "$d/pending.txt"'}
    ;;
  --install)
    echo "$@" > "$d/argv.txt"
    cat > "$d/stdin.txt"
    ${mode === "install-fails" ? 'echo "Install failed: authentication was refused"; exit 1' : ""}
    ${mode === "install-hangs" ? "sleep 60" : ""}
    printf 'Software Update Tool\\n\\nFinding available software\\nNo new software available.\\n' > "$d/pending.txt"
    echo 2000 > "$d/boot"
    ;;
esac
`,
  )
  chmodSync(path.join(bin, "softwareupdate"), 0o755)
  return bin
}

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name)
    return entry.isDirectory() ? filesUnder(full) : [full]
  })

const updateOnce = (mode: Mode, { interruptAfterMs }: { interruptAfterMs?: number } = {}) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-runner-update-"))
  try {
    const bin = stub(directory, mode)
    const vars = path.join(directory, "vars.json")
    writeFileSync(
      vars,
      JSON.stringify({
        admin_username: "andrew",
        admin_password: canary,
        macos_boot_probe: `cat ${directory}/boot`,
        macos_update_log: `${directory}/update.log`,
        macos_poll_delay: 1,
      }),
      { mode: 0o600 },
    )
    const run = spawnSync(
      "ansible-playbook",
      ["--connection", "local", "--inventory", "localhost,", "--extra-vars", `@${vars}`, play],
      {
        encoding: "utf8",
        timeout: interruptAfterMs,
        killSignal: "SIGINT",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCAL_TEMP: path.join(directory, "local-tmp"),
          ANSIBLE_REMOTE_TEMP: path.join(directory, "remote-tmp"),
        },
      },
    )
    // Where the canary may be found: what the installer received as its stdin is the one allowed place.
    const argv = existsSync(path.join(directory, "argv.txt")) ? readFileSync(path.join(directory, "argv.txt"), "utf8") : ""
    const stdin = existsSync(path.join(directory, "stdin.txt")) ? readFileSync(path.join(directory, "stdin.txt"), "utf8") : ""
    const everythingElse = filesUnder(directory)
      .filter((file) => file !== vars && path.basename(file) !== "stdin.txt")
      .filter((file) => statSync(file).isFile())
      .map((file) => readFileSync(file, "utf8"))
      .join("\n")
    const leaked = [run.stdout, run.stderr, argv, everythingElse].some((text) => (text ?? "").includes(canary))
    return { status: run.status, output: `${run.stdout}${run.stderr}`, argv, stdin, leaked, boot: readFileSync(path.join(directory, "boot"), "utf8").trim() }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)

// Intent: the captain's "I never see the password": it is a secret held by the app and reaches the
// installer only as its input. The suite is skipped on a computer without ansible-playbook.
const suite = hasAnsible ? describe : describe.skip
suite("the macOS update task and the admin password", () => {
  it("installs a pending update, waits for the new boot, and leaves the password only in the installer's input", () => {
    const result = updateOnce("installs")
    expect({ status: result.status, boot: result.boot, stdin: result.stdin.trim() === canary, leaked: result.leaked }).toEqual({
      status: 0,
      boot: "2000",
      stdin: true,
      leaked: false,
    })
    expect(result.argv).toContain("macOS Tahoe 27.4-27E100")
    expect(result.argv).toContain("--restart")
  })

  it("fails without leaking the password when the installer refuses it", () => {
    const result = updateOnce("install-fails")
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("did not restart")
    expect(result.leaked).toBe(false)
  })

  it("leaks nothing when the run is interrupted during the install", () => {
    const result = updateOnce("install-hangs", { interruptAfterMs: 15_000 })
    expect(result.status).not.toBe(0)
    expect(result.leaked).toBe(false)
  })

  it("stops when the update list cannot be read, rather than reading it as no update", () => {
    const result = updateOnce("listing-fails")
    expect(result.status).not.toBe(0)
    expect(result.argv).toBe("")
  })

  it("installs nothing and needs no password when no update is pending", () => {
    const result = updateOnce("nothing-pending")
    expect({ status: result.status, argv: result.argv }).toEqual({ status: 0, argv: "" })
  })
})
