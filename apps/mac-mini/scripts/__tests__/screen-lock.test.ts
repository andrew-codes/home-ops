import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the captain's answer on the deploy card (HOO-981): andrew's own screen lock is off, so the desktop
// opens with no password, and the deploy needs neither sudo nor the admin password for it. A second deploy
// changes nothing. The real task runs against a stand-in defaults that keeps the setting in a file.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "screen-lock-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const standIn = `#!/bin/bash
echo "defaults $*" >> "$STATE/calls"
[ "$1" = "read" ] && [ "$2" = "com.apple.screensaver" ] && [ "$3" = "askForPassword" ] || [ "$1" = "write" ] || exit 1
if [ "$1" = "read" ]; then [ -f "$STATE/lock" ] && cat "$STATE/lock" && exit 0; exit 1; fi
[ "$4" = "-int" ] || exit 1
echo "$5" > "$STATE/lock"
`

const withLock = (
  extra: Record<string, unknown>,
  stored: string | undefined,
  use: (run: () => { rc: number; output: string }, state: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "screen-lock-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (stored !== undefined)
      writeFileSync(path.join(state, "lock"), `${stored}\n`)
    writeFileSync(path.join(bin, "defaults"), standIn)
    // The deploy play runs as root by sudo; a task that needs andrew's own setting must not reach sudo.
    writeFileSync(
      path.join(bin, "sudo"),
      `#!/bin/bash\necho "sudo $*" >> "$STATE/calls"\nexit 1\n`,
    )
    for (const name of ["defaults", "sudo"])
      chmodSync(path.join(bin, name), 0o755)
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    use(() => {
      const result = spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          JSON.stringify({ admin_username: "andrew", ...extra }),
          path.join(copy, "play.yml"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            STATE: state,
            HOME: root,
            ANSIBLE_NOCOLOR: "1",
            ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
            ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
          },
        },
      )
      return {
        rc: result.status ?? -1,
        output: `${result.stdout}${result.stderr}`,
      }
    }, state)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("andrew's screen lock", () => {
  it("turns the lock off for andrew, and changes nothing on a second deploy", () => {
    withLock({}, "1", (run, state) => {
      const first = run()
      expect(first.rc).toBe(0)
      expect(readFileSync(path.join(state, "lock"), "utf8").trim()).toBe("0")
      const second = run()
      expect(second.rc).toBe(0)
      expect(second.output).toMatch(/changed=0/)
    })
  })

  it("turns the lock on again when the deploy keeps it on", () => {
    withLock({ screen_lock_on: true }, "0", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(readFileSync(path.join(state, "lock"), "utf8").trim()).toBe("1")
    })
  })

  it("runs as andrew with no sudo and no password for the lock", () => {
    withLock({}, undefined, (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(existsSync(path.join(state, "lock"))).toBe(true)
      const calls = readFileSync(path.join(state, "calls"), "utf8")
      expect(calls).not.toMatch(/sudo|-password/)
      expect(
        calls
          .trim()
          .split("\n")
          .every((line) => /^defaults (read|write) /.test(line)),
      ).toBe(true)
    })
  })
})
