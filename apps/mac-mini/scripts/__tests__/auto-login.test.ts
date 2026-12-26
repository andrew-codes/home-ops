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
// it. The captain's words on HOO-984: setting up automatic sign-in belongs in the deploy, and the deploy
// must not report success while the stored sign-in password file is missing. The real task runs against
// stand-ins for sysadminctl and defaults that keep the setting in a file.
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
  // macOS writes the sign-in password file with the setting; WRITES_PASSWORD_FILE=no makes the stand-in report
  // success without it, the gap the deploy must catch.
  sysadminctl: `#!/bin/bash
echo "sysadminctl $1 $2 $3" >> "$STATE/calls"
case "$2" in
  set)
    echo "$4" > "$STATE/autologin"
    [ "$WRITES_PASSWORD_FILE" = "no" ] || touch "$STATE/kcpassword"
    ;;
  off) rm -f "$STATE/autologin" "$STATE/kcpassword" ;;
  *) exit 1 ;;
esac
`,
}

// The file the stand-in writes is the one the task checks: the play names it through auto_login_password_file.
const withLogin = (
  extra: Record<string, unknown>,
  stored: string | undefined,
  use: (run: () => { rc: number; output: string }, state: string) => void,
  setup: { passwordFile?: boolean; sysadminWritesFile?: boolean } = {},
) => {
  const root = mkdtempSync(path.join(tmpdir(), "auto-login-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (stored !== undefined)
      writeFileSync(path.join(state, "autologin"), `${stored}\n`)
    if (setup.passwordFile ?? stored !== undefined)
      writeFileSync(path.join(state, "kcpassword"), "")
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
          JSON.stringify({
            admin_username: "andrew",
            auto_login_password_file: path.join(state, "kcpassword"),
            auto_login_console_command: "echo andrew",
            ...extra,
          }),
          path.join(copy, "play.yml"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            STATE: state,
            WRITES_PASSWORD_FILE:
              setup.sysadminWritesFile === false ? "no" : "yes",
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

  // Intent: the captain's words on HOO-984 (the sign-in did not return after a restart because the password
  // file was missing while the setting named andrew): a deploy repairs that and changes nothing else.
  it("writes the sign-in password again when the setting names andrew but the file is gone", () => {
    withLogin(
      { auto_login: true, admin_password: "pw-typed-in-test" },
      "andrew",
      (run, state) => {
        const result = run()
        expect(result.rc).toBe(0)
        expect(existsSync(path.join(state, "kcpassword"))).toBe(true)
        expect(readFileSync(path.join(state, "calls"), "utf8")).toMatch(
          /sysadminctl -autologin set/,
        )
      },
      { passwordFile: false },
    )
  })

  it("asks for the admin password when the setting names andrew but the file is gone", () => {
    withLogin(
      { auto_login: true },
      "andrew",
      (run, state) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(/Automatic login needs the admin password/)
        expect(existsSync(path.join(state, "kcpassword"))).toBe(false)
      },
      { passwordFile: false },
    )
  })

  // Intent: the captain's words on HOO-984: when nobody is signed in, the step stops with a plain message
  // to sign in once first, instead of reporting a change that macOS does not keep.
  it("stops with a message to sign in first while nobody is signed in, and writes nothing", () => {
    withLogin(
      {
        auto_login: true,
        admin_password: "pw-typed-in-test",
        auto_login_console_command: "echo root",
      },
      undefined,
      (run, state) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(/Sign in once as andrew through Screen Sharing/)
        const calls = existsSync(path.join(state, "calls"))
          ? readFileSync(path.join(state, "calls"), "utf8")
          : ""
        expect(calls).not.toMatch(/sysadminctl/)
      },
    )
  })

  it("fails the deploy when sysadminctl reports the change but leaves no password file", () => {
    withLogin(
      { auto_login: true, admin_password: "pw-typed-in-test" },
      undefined,
      (run) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(/sysadminctl reported the change, but .* is missing/)
      },
      { sysadminWritesFile: false },
    )
  })

  it("turns automatic login off when the captain's answer is to sign in", () => {
    withLogin({ auto_login: false }, "andrew", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(existsSync(path.join(state, "autologin"))).toBe(false)
    })
  })
})
