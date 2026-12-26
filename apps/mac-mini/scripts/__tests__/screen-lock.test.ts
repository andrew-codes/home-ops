import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the captain's answer on the deploy card (HOO-981): andrew's screen lock is off, so the desktop opens
// with no password. macOS 27 reads that lock through sysadminctl -screenLock, and turning it off needs andrew's
// password, which the deploy passes on standard input and never as an argument. A second deploy changes nothing.
// The real task runs against stand-ins for sysadminctl and sudo that keep the setting in a file.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "screen-lock-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0
const password = "pw-typed-in-test"

// The lock is "off" in the file when the deploy has turned it off; otherwise macOS reports the lock as immediate.
// Turning it off or on reads the password from standard input and refuses any other.
const sysadminctl = `#!/bin/bash
echo "sysadminctl $*" >> "$STATE/calls"
if [ "\${STANDIN_ROOT:-}" = 1 ]; then echo "sysadminctl ran as root, so it would act on root's lock" >&2; exit 97; fi
if [ "$1" = "-screenLock" ] && [ "$2" = "status" ]; then
  if [ "$(cat "$STATE/lock" 2>/dev/null)" = "off" ]; then echo "screenLock delay is off"; else echo "screenLock delay is immediate"; fi
  exit 0
fi
[ "$1" = "-screenLock" ] && [ "$3" = "-password" ] && [ "$4" = "-" ] || exit 1
IFS= read -r typed
[ "$typed" = "\${EXPECTED_PASSWORD}" ] || exit 1
case "$2" in
  off) echo off > "$STATE/lock" ;;
  immediate) rm -f "$STATE/lock" ;;
  *) exit 1 ;;
esac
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
    writeFileSync(path.join(bin, "sysadminctl"), sysadminctl)
    // The deploy play runs its tasks as root through sudo, as the automatic-login task does. Ansible runs the module
    // itself under sudo, so the stand-in marks the run as root and sysadminctl refuses to act in that run:
    // sysadminctl takes no user name and acts on the account that runs it, so the screen lock tasks must set
    // become: false.
    writeFileSync(
      path.join(bin, "sudo"),
      `#!/bin/bash
echo "sudo $*" >> "$STATE/calls"
export STANDIN_ROOT=1
while [ $# -gt 0 ]; do case "$1" in -u) shift 2 ;; -*) shift ;; *) break ;; esac; done
exec "$@"
`,
    )
    for (const name of ["sysadminctl", "sudo"])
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
            EXPECTED_PASSWORD: password,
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
  it("turns the lock off with the password on standard input, and changes nothing on a second deploy", () => {
    withLock({ admin_password: password }, undefined, (run, state) => {
      const first = run()
      expect(first.rc).toBe(0)
      expect(readFileSync(path.join(state, "lock"), "utf8").trim()).toBe("off")
      const calls = readFileSync(path.join(state, "calls"), "utf8")
      expect(calls).toMatch(/sysadminctl -screenLock off -password -/)
      expect(calls).not.toContain(password)
      const second = run()
      expect(second.rc).toBe(0)
      expect(second.output).toMatch(/changed=0/)
    })
  })

  it("turns the lock on again when the deploy keeps it on", () => {
    withLock(
      { admin_password: password, screen_lock_on: true },
      "off",
      (run, state) => {
        const result = run()
        expect(result.rc).toBe(0)
        expect(existsLock(state)).toBe(false)
      },
    )
  })

  it("needs no password when the lock is already off", () => {
    withLock({}, "off", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(
        /screenLock (off|immediate)/,
      )
    })
  })

  it("refuses to change the lock without the admin password", () => {
    withLock({}, undefined, (run, state) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(
        /Changing the screen lock needs the admin password/,
      )
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(
        /screenLock (off|immediate)/,
      )
    })
  })
})

const existsLock = (state: string) => {
  try {
    readFileSync(path.join(state, "lock"))
    return true
  } catch {
    return false
  }
}
