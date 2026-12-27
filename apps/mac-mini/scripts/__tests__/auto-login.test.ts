import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"

// Intent: the captain's answer to how the Mac returns after a restart (HOO-981, question 1), and the captain's
// choice on HOO-984 to write the sign-in file from the deploy: automatic login for andrew alone, with the
// password kept in macOS's stored file, owned by root and private. A second deploy changes nothing, and
// turning automatic login off with the answer "sign in myself" ends it. The deploy must not report success
// while the stored file is missing. The real encoder (files/kcpassword.pl) runs against a scratch folder; the
// defaults command is a stand-in that keeps the setting in a file, and the writer is a wrapper that records
// its arguments and environment before it runs the real encoder.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "autologin-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const PASSWORD = "pw-typed-in-test"

// The XOR key macOS uses for /etc/kcpassword, typed here from the published scheme. The expected bytes are
// built from it, not from the encoder under test.
const KEY = [0x7d, 0x89, 0x52, 0x23, 0xd2, 0xbc, 0xdd, 0xea, 0xa3, 0xb9, 0x1f]
const expectedSignInFile = (password: string): Buffer => {
  const size = (Math.floor(password.length / 12) + 1) * 12
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) {
    const plain = i < password.length ? password.charCodeAt(i) : 0
    bytes[i] = plain ^ KEY[i % KEY.length]
  }
  return bytes
}

const standIn = {
  defaults: `#!/bin/bash
echo "defaults $*" >> "$STATE/calls"
[ "$2" = "/Library/Preferences/com.apple.loginwindow" ] || exit 1
case "$1" in
  read) [ -f "$STATE/autologin" ] && cat "$STATE/autologin" && exit 0; exit 1 ;;
  write) echo "$4" > "$STATE/autologin" ;;
  delete) rm -f "$STATE/autologin" ;;
  *) exit 1 ;;
esac
`,
  // The wrapper records what the writer was given: its arguments, and whether the password is in its
  // environment. WRITES_FILE=no makes it stop before writing, the gap the deploy must catch.
  writer: `#!/bin/bash
echo "writer program=$1 file=$3 owner=$4 group=$5" >> "$STATE/calls"
echo "writer-env-holds-password $(env | grep -c pw-typed-in-test)" >> "$STATE/calls"
[ "$WRITES_FILE" = "no" ] && exit 0
exec /usr/bin/perl "$@"
`,
}

const groupName = (() => {
  const result = spawnSync("id", ["-gn"], { encoding: "utf8" })
  return result.stdout.trim()
})()

// The file the writer makes is the one the task checks: the play names it through auto_login_password_file.
const withLogin = (
  extra: Record<string, unknown>,
  stored: string | undefined,
  use: (run: () => { rc: number; output: string }, state: string) => void,
  setup: {
    passwordFile?: boolean
    writesFile?: boolean
    fileContent?: Buffer
    fileMode?: number
  } = {},
) => {
  const root = mkdtempSync(path.join(tmpdir(), "auto-login-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (stored !== undefined)
      writeFileSync(path.join(state, "autologin"), `${stored}\n`)
    if (setup.fileContent !== undefined)
      writeFileSync(path.join(state, "kcpassword"), setup.fileContent)
    else if (setup.passwordFile ?? stored !== undefined)
      writeFileSync(path.join(state, "kcpassword"), "")
    if (setup.fileMode !== undefined)
      chmodSync(path.join(state, "kcpassword"), setup.fileMode)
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
            auto_login_writer: path.join(bin, "writer"),
            auto_login_file_owner: userInfo().username,
            auto_login_file_group: groupName,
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
            WRITES_FILE: setup.writesFile === false ? "no" : "yes",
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

const callsOf = (state: string) =>
  existsSync(path.join(state, "calls"))
    ? readFileSync(path.join(state, "calls"), "utf8")
    : ""

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("automatic login for andrew", () => {
  it("writes the sign-in file for andrew with the encoded password, mode 600, and a second deploy changes nothing", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      undefined,
      (run, state) => {
        const first = run()
        expect(first.rc).toBe(0)
        expect(readFileSync(path.join(state, "autologin"), "utf8").trim()).toBe(
          "andrew",
        )
        const file = path.join(state, "kcpassword")
        expect(readFileSync(file).equals(expectedSignInFile(PASSWORD))).toBe(true)
        expect(statSync(file).mode & 0o777).toBe(0o600)
        const second = run()
        expect(second.rc).toBe(0)
        expect(second.output).toMatch(/changed=0/)
      },
    )
  })

  // Intent: the captain's choice on HOO-984: macOS reads a password it expects in whole blocks of twelve bytes,
  // so a twelve-byte password gets a block of zero bytes after it, and the decoder finds the end there.
  it("pads a password of exactly twelve bytes with a whole block of zero bytes", () => {
    const twelve = "twelve-chars"
    expect(twelve).toHaveLength(12)
    withLogin(
      { auto_login: true, admin_password: twelve },
      undefined,
      (run, state) => {
        expect(run().rc).toBe(0)
        const bytes = readFileSync(path.join(state, "kcpassword"))
        expect(bytes).toHaveLength(24)
        expect(bytes.equals(expectedSignInFile(twelve))).toBe(true)
      },
    )
  })

  // Intent: the captain's choice on HOO-984 (the file holds the password, readable by root): the password must
  // never reach a command line or the environment of the writer, and the deploy's output must not print it.
  it("keeps the admin password off the writer's arguments, its environment and the deploy's output", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      undefined,
      (run, state) => {
        const result = run()
        expect(result.rc).toBe(0)
        const calls = callsOf(state)
        expect(calls).toMatch(/^writer program=-e file=/m)
        expect(calls).toMatch(/writer-env-holds-password 0/)
        expect(calls).not.toContain(PASSWORD)
        expect(result.output).not.toContain(PASSWORD)
      },
    )
  })

  // Intent: the review of HOO-999 on beca6dc03: the Mac has no copy of the checkout, so the writer must get the
  // program text from the controller, never a path into the deployment folder that exists only here.
  it("gives the writer the program text, not a file from the deployment folder", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      undefined,
      (run, state) => {
        expect(run().rc).toBe(0)
        const calls = callsOf(state)
        expect(calls).toMatch(/^writer program=-e file=/m)
        expect(calls).not.toMatch(/kcpassword\.pl/)
        expect(calls).not.toMatch(/deployment/)
      },
    )
  })

  // Intent: the review of HOO-999 on beca6dc03: a password that changed must reach the Mac; the file is replaced
  // only when its bytes differ, so the restart signs in with the password the deploy was given.
  it("replaces a stored sign-in file that holds another password, and reports the change", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      "andrew",
      (run, state) => {
        const result = run()
        expect(result.rc).toBe(0)
        expect(result.output).toMatch(/changed=1/)
        const file = path.join(state, "kcpassword")
        expect(readFileSync(file).equals(expectedSignInFile(PASSWORD))).toBe(true)
        expect(statSync(file).mode & 0o777).toBe(0o600)
      },
      { fileContent: expectedSignInFile("an-older-password") },
    )
  })

  // Intent: the review of HOO-999 on beca6dc03: a file left readable by others must never be written in place,
  // since writing in place keeps its mode and the new password would be readable until a chmod.
  it("replaces a sign-in file left readable by others with a new private file, never in place", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      "andrew",
      (run, state) => {
        const file = path.join(state, "kcpassword")
        const before = statSync(file).ino
        const result = run()
        expect(result.rc).toBe(0)
        const after = statSync(file)
        expect(after.ino).not.toBe(before)
        expect(after.mode & 0o777).toBe(0o600)
        expect(readFileSync(file).equals(expectedSignInFile(PASSWORD))).toBe(true)
      },
      { fileContent: expectedSignInFile(PASSWORD), fileMode: 0o644 },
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
      expect(callsOf(state)).not.toMatch(/^writer /m)
    })
  })

  // Intent: the captain's words on HOO-984 (the sign-in did not return after a restart because the password
  // file was missing while the setting named andrew): a deploy repairs that and changes nothing else.
  it("writes the sign-in file again when the setting names andrew but the file is gone", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      "andrew",
      (run, state) => {
        const result = run()
        expect(result.rc).toBe(0)
        expect(readFileSync(path.join(state, "kcpassword")).equals(expectedSignInFile(PASSWORD))).toBe(true)
        expect(callsOf(state)).toMatch(/^writer /m)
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

  // Intent: the captain's words on HOO-984: the deploy must not report success while the stored file is missing.
  it("fails the deploy when the writer leaves no sign-in file, and sets nothing", () => {
    withLogin(
      { auto_login: true, admin_password: PASSWORD },
      undefined,
      (run, state) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(/is not the stored sign-in file macOS reads/)
        expect(existsSync(path.join(state, "autologin"))).toBe(false)
      },
      { writesFile: false },
    )
  })

  it("turns automatic login off, and removes the sign-in file, when the captain's answer is to sign in", () => {
    withLogin({ auto_login: false }, "andrew", (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(existsSync(path.join(state, "autologin"))).toBe(false)
      expect(existsSync(path.join(state, "kcpassword"))).toBe(false)
    }, { passwordFile: true })
  })
})
