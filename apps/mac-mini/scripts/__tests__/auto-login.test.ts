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

// Intent: the captain's answer to how the Mac returns after a restart (HOO-981, question 1): automatic
// login for andrew alone, with the admin password, which sysadminctl checks before it writes it. A
// second deploy changes nothing, and turning automatic login off with the answer "sign in myself" ends
// it. The real task runs against stand-ins for sysadminctl and defaults that keep the setting in a file.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "autologin-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const standIn = {
  defaults: `#!/bin/bash
echo "defaults $*" >> "$STATE/calls"
[ "$2" = "/Library/Preferences/com.apple.loginwindow" ] || exit 1
[ -f "$STATE/autologin" ] && cat "$STATE/autologin" && exit 0
exit 1
`,
  sysadminctl: `#!/bin/bash
echo "sysadminctl $1 $2 $3" >> "$STATE/calls"
case "$2" in
  set) echo "$4" > "$STATE/autologin" ;;
  off) rm -f "$STATE/autologin" ;;
  *) exit 1 ;;
esac
`,
}

const withLogin = (
  extra: Record<string, unknown>,
  stored: string | undefined,
  use: (run: () => { rc: number; output: string }, state: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "auto-login-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (stored !== undefined)
      writeFileSync(path.join(state, "autologin"), `${stored}\n`)
    for (const [name, body] of Object.entries(standIn)) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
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
suite("automatic login for andrew", () => {
  it("turns it on for andrew with the admin password, and changes nothing on a second deploy", () => {
    withLogin(
      { auto_login: true, admin_password: "pw-typed-in-test" },
      undefined,
      (run, state) => {
        const first = run()
        expect(first.rc).toBe(0)
        expect(readFileSync(path.join(state, "autologin"), "utf8").trim()).toBe(
          "andrew",
        )
        const second = run()
        expect(second.rc).toBe(0)
        expect(second.output).toMatch(/changed=0/)
      },
    )
  })

  it("names no account but andrew, and refuses to run without the admin password", () => {
    withLogin(
      { auto_login: true, auto_login_user: "c4-ci" },
      undefined,
      (run, state) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(/Automatic login may name only andrew/)
        expect(existsSync(path.join(state, "autologin"))).toBe(false)
      },
    )
    withLogin({ auto_login: true }, undefined, (run, state) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(/Automatic login needs the admin password/)
      expect(existsSync(path.join(state, "autologin"))).toBe(false)
    })
  })

  // Intent: the review finding on HOO-984 (4ef4e6d): the README's passwordless deploy must still run on a
  // Mac that already signs andrew in, so the password is required only when automatic login must change.
  it("runs without the admin password on a Mac that already signs andrew in", () => {
    withLogin({ auto_login: true }, "andrew", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(
        /sysadminctl/,
      )
    })
  })

  it("turns automatic login off when the captain's answer is to sign in", () => {
    withLogin({ auto_login: false }, "andrew", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(existsSync(path.join(state, "autologin"))).toBe(false)
    })
  })
})
