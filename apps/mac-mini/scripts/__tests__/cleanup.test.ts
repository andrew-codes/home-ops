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

// Intent: the approved plan for the Mac mini (HOO-981, spec items 2 and 9): a deploy deletes the two
// CI accounts, their homes, their start-up items and automatic login only when it names one of them,
// ends only their sessions, never touches the admin user's account, home, session or processes, and
// refuses an account that is an administrator, the admin user or has the admin user's number. A second
// deploy changes nothing. The real tasks run against stand-ins for dscl, id, launchctl, pgrep and
// defaults that read and write a temporary account database; the expected values are typed here.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "cleanup-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const ADMIN = "andrew"
const ADMIN_UID = "501"
const BACKROOM = "backroom-ci"
const BACKROOM_UID = "502"
const C4 = "c4-ci"
const C4_UID = "503"

// Stand-ins. Every call is appended to $STATE/calls. An account is $STATE/accounts/<name> holding
// "<uid> <groups>"; a session is $STATE/procs/<uid>, which launchctl bootout of that domain ends.
const standIn = {
  dscl: `#!/bin/bash
S="$STATE"
echo "dscl $*" >> "$S/calls"
case "$2" in
  -read) name="\${3#/Users/}"
    if [ -f "$S/accounts/$name" ]; then echo "UniqueID: $(cut -d' ' -f1 "$S/accounts/$name")"; else exit 56; fi ;;
  -delete) rm -f "$S/accounts/\${3#/Users/}" ;;
  *) exit 1 ;;
esac
`,
  id: `#!/bin/bash
S="$STATE"
echo "id $*" >> "$S/calls"
[ -f "$S/accounts/$2" ] || exit 1
case "$1" in
  -u) cut -d' ' -f1 "$S/accounts/$2" ;;
  -Gn) cut -d' ' -f2- "$S/accounts/$2" ;;
  *) exit 1 ;;
esac
`,
  launchctl: `#!/bin/bash
S="$STATE"
echo "launchctl $*" >> "$S/calls"
case "$1" in
  bootout) rm -f "$S/procs/\${2#*/}" ;;
esac
`,
  pgrep: `#!/bin/bash
S="$STATE"
echo "pgrep $*" >> "$S/calls"
[ -f "$S/procs/$2" ] && echo 4242 && exit 0
exit 1
`,
  defaults: `#!/bin/bash
S="$STATE"
echo "defaults $*" >> "$S/calls"
case "$1" in
  read) [ -f "$S/autologin" ] && cat "$S/autologin" && exit 0; exit 1 ;;
  delete) rm -f "$S/autologin" ;;
esac
`,
}

type Setup = {
  accounts: Record<string, string>
  sessions: string[]
  autologin?: string
}

const withAccounts = (
  setup: Setup,
  use: (run: () => { rc: number; output: string }, root: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "cleanup-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    const users = path.join(root, "Users")
    const launch = path.join(root, "LaunchDaemons")
    mkdirSync(path.join(state, "accounts"), { recursive: true })
    mkdirSync(path.join(state, "procs"), { recursive: true })
    mkdirSync(bin)
    mkdirSync(users)
    mkdirSync(launch)
    for (const [name, value] of Object.entries(setup.accounts)) {
      writeFileSync(path.join(state, "accounts", name), `${value}\n`)
      mkdirSync(path.join(users, name))
      writeFileSync(path.join(users, name, "data"), "home\n")
    }
    for (const uid of setup.sessions) {
      writeFileSync(path.join(state, "procs", uid), "running\n")
    }
    if (setup.autologin) {
      writeFileSync(path.join(state, "autologin"), `${setup.autologin}\n`)
    }
    writeFileSync(
      path.join(launch, `com.${BACKROOM}.runner.plist`),
      `<plist><string>${BACKROOM}</string></plist>\n`,
    )
    writeFileSync(
      path.join(launch, "com.example.app.plist"),
      `<plist><string>/Applications/Infinitary.app/${C4}-notes</string></plist>\n`,
    )
    writeFileSync(
      path.join(launch, `com.${ADMIN}.helper.plist`),
      `<plist><string>${ADMIN}</string></plist>\n`,
    )
    for (const [name, body] of Object.entries(standIn)) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    const extra = {
      admin_username: ADMIN,
      admin_home: path.join(users, ADMIN),
      users_root: users,
      ci_launch_dirs: [launch],
      ci_staging_dir: path.join(root, "staging"),
    }
    mkdirSync(path.join(root, "staging"))
    writeFileSync(path.join(root, "staging", "runner.tar.gz"), "tar\n")
    use(() => {
      const result = spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          JSON.stringify(extra),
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
    }, root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(240_000)
const suite = hasAnsible ? describe : describe.skip
suite("removing the CI accounts", () => {
  it("removes both CI accounts, their homes, start-up items and automatic login, and leaves the admin user alone", () => {
    withAccounts(
      {
        accounts: {
          [ADMIN]: `${ADMIN_UID} staff admin`,
          [BACKROOM]: `${BACKROOM_UID} staff`,
          [C4]: `${C4_UID} staff`,
        },
        sessions: [ADMIN_UID, C4_UID],
        autologin: C4,
      },
      (run, root) => {
        const first = run()
        expect(first.rc).toBe(0)
        const users = path.join(root, "Users")
        const state = path.join(root, "state")
        expect(existsSync(path.join(state, "accounts", BACKROOM))).toBe(false)
        expect(existsSync(path.join(state, "accounts", C4))).toBe(false)
        expect(existsSync(path.join(users, BACKROOM))).toBe(false)
        expect(existsSync(path.join(users, C4))).toBe(false)
        expect(existsSync(path.join(root, "staging"))).toBe(false)
        expect(
          existsSync(
            path.join(root, "LaunchDaemons", `com.${BACKROOM}.runner.plist`),
          ),
        ).toBe(false)
        expect(existsSync(path.join(state, "autologin"))).toBe(false)
        // The admin user keeps its account, home, session and start-up item.
        expect(existsSync(path.join(state, "accounts", ADMIN))).toBe(true)
        expect(existsSync(path.join(users, ADMIN, "data"))).toBe(true)
        expect(existsSync(path.join(state, "procs", ADMIN_UID))).toBe(true)
        expect(
          existsSync(
            path.join(root, "LaunchDaemons", `com.${ADMIN}.helper.plist`),
          ),
        ).toBe(true)
        expect(
          existsSync(path.join(root, "LaunchDaemons", "com.example.app.plist")),
        ).toBe(true)
        const calls = readFileSync(path.join(state, "calls"), "utf8")
        expect(calls).not.toMatch(new RegExp(`/${ADMIN_UID}\\b`))
        expect(calls).toMatch(new RegExp(`launchctl bootout gui/${C4_UID}`))
      },
    )
  })

  it("changes nothing on a second deploy", () => {
    withAccounts(
      {
        accounts: { [ADMIN]: `${ADMIN_UID} staff admin` },
        sessions: [ADMIN_UID],
      },
      (run) => {
        const first = run()
        expect(first.rc).toBe(0)
        const second = run()
        expect(second.rc).toBe(0)
        expect(second.output).toMatch(/changed=0/)
      },
    )
  })

  it("refuses a CI account that is an administrator and deletes nothing", () => {
    withAccounts(
      {
        accounts: {
          [ADMIN]: `${ADMIN_UID} staff admin`,
          [BACKROOM]: `${BACKROOM_UID} staff admin`,
        },
        sessions: [],
      },
      (run, root) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(result.output).toMatch(
          /is not a CI account this cleanup may delete/,
        )
        expect(existsSync(path.join(root, "state", "accounts", BACKROOM))).toBe(
          true,
        )
        expect(existsSync(path.join(root, "Users", BACKROOM, "data"))).toBe(
          true,
        )
      },
    )
  })

  it("refuses a CI account that has the admin user's number", () => {
    withAccounts(
      {
        accounts: {
          [ADMIN]: `${ADMIN_UID} staff admin`,
          [BACKROOM]: `${ADMIN_UID} staff`,
        },
        sessions: [],
      },
      (run, root) => {
        const result = run()
        expect(result.rc).not.toBe(0)
        expect(existsSync(path.join(root, "state", "accounts", BACKROOM))).toBe(
          true,
        )
      },
    )
  })

  it("leaves automatic login alone when it names the admin user", () => {
    withAccounts(
      {
        accounts: { [ADMIN]: `${ADMIN_UID} staff admin` },
        sessions: [ADMIN_UID],
        autologin: ADMIN,
      },
      (run, root) => {
        const result = run()
        expect(result.rc).toBe(0)
        expect(
          readFileSync(path.join(root, "state", "autologin"), "utf8").trim(),
        ).toBe(ADMIN)
      },
    )
  })
})
