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

// Intent: the captain's Screen Sharing request, and the live finding that Screen Sharing turned on
// from the command line signs a viewer in and then shows nothing. The deploy must stop with the
// clicks that give Screen Sharing the screen, go on once macOS grants its agent both the screen
// and clicks, and name full disk access only when macOS refuses the read. The real tasks run the
// real query in sqlite3 against a disposable database with macOS 27's privacy table, beside a
// stand-in nc that prints the Mac mini's banner.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "screen-play.yml")
const privacyTable = readFileSync(
  path.join(__dirname, "fixtures", "tcc-access.sql"),
  "utf8",
)
const sqlite3 = spawnSync("sh", ["-c", "command -v sqlite3"], {
  encoding: "utf8",
}).stdout.trim()
const hasTools =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status ===
    0 && sqlite3 !== ""

type Printed = { out: string; err?: string; rc?: number }
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
const standIn = ({ out, err = "", rc = 0 }: Printed) =>
  `#!/bin/sh\nprintf '%s' ${quote(out)}\nprintf '%s' ${quote(err)} >&2\nexit ${rc}\n`
// The real sqlite3, for the disposable database alone: a deploy that reads any other path, such
// as the system database of the computer running the test, gets a refusal instead.
const onlyReads = (database: string) =>
  `#!/bin/sh\n[ "$1" = -readonly ] && [ "$2" = ${quote(database)} ] || { echo "this test reads only its own database" >&2; exit 97; }\nexec ${quote(sqlite3)} "$@"\n`

// grants: SQL run on the disposable database before the deploy reads it. sqlite3: a stand-in
// printing what macOS's sqlite3 prints when the read fails; the deploy then names the real system
// location, which the stand-in never opens.
const deploy = (
  mac: { nc: Printed } & ({ grants: string } | { sqlite3: Printed }),
) => {
  const root = mkdtempSync(path.join(tmpdir(), "screen-check-test-"))
  try {
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    const install = (name: string, script: string) => {
      writeFileSync(path.join(bin, name), script)
      chmodSync(path.join(bin, name), 0o755)
    }
    install("nc", standIn(mac.nc))
    const extraVars: string[] = []
    if ("grants" in mac) {
      const database = path.join(root, "TCC.db")
      const made = spawnSync(sqlite3, [database], {
        input: `${privacyTable}\n${mac.grants}\n`,
        encoding: "utf8",
      })
      expect({ rc: made.status, err: made.stderr }).toEqual({ rc: 0, err: "" })
      install("sqlite3", onlyReads(database))
      extraVars.push(
        "--extra-vars",
        JSON.stringify({ screen_permission_db: database }),
      )
    } else {
      install("sqlite3", standIn(mac.sqlite3))
    }
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    const result = spawnSync(
      "ansible-playbook",
      [
        "--connection",
        "local",
        "--inventory",
        "localhost,",
        ...extraVars,
        path.join(copy, "play.yml"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const banner = { out: "RFB 003.889\n" }
const agent = "client = 'com.apple.screensharing.agent'"
// Screen Sharing's agent holds both grants, as after the switch in System Settings.
const granted = ""
// Neither grant, as on the Mac mini before the switch.
const beforeTheSwitch = `delete from access where ${agent};`
// Screen capture granted; clicks refused (an auth_value of 0).
const captureAlone = `update access set auth_value = 0 where ${agent} and service = 'kTCCServicePostEvent';`
// Clicks granted; screen capture granted only to another app.
const clicksAlone = `delete from access where ${agent} and service = 'kTCCServiceScreenCapture';`
const clicks = /Switch Screen Sharing off if it is on, then on again/
const fullDiskAccess = /Allow full disk access\s+for remote users/
const outcome = (run: { rc: number; output: string }) => ({
  rc: run.rc,
  clicks: clicks.test(run.output),
})

jest.setTimeout(120_000)
const suite = hasTools ? describe : describe.skip
suite("the deploy's Screen Sharing check", () => {
  it("goes on when Screen Sharing answers and its agent may read the screen and take clicks", () => {
    expect(outcome(deploy({ nc: banner, grants: granted }))).toEqual({
      rc: 0,
      clicks: false,
    })
  })

  it("stops with the clicks while macOS grants Screen Sharing neither the screen nor clicks", () => {
    expect(outcome(deploy({ nc: banner, grants: beforeTheSwitch }))).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  it("stops with the clicks while macOS refuses Screen Sharing clicks but grants it the screen", () => {
    expect(outcome(deploy({ nc: banner, grants: captureAlone }))).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  it("stops with the clicks while only another app may read the screen", () => {
    expect(outcome(deploy({ nc: banner, grants: clicksAlone }))).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  it("stops with the clicks when Screen Sharing is off", () => {
    expect(
      outcome(deploy({ nc: { out: "", rc: 1 }, grants: granted })),
    ).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  // What macOS 27's sqlite3 printed on Andrew's MacBook Pro for the system database, read by a
  // process without full disk access (the file itself is readable to every account).
  it("names Remote Login's full disk access when macOS refuses to let the session read the privacy database", () => {
    const refused =
      'Error: unable to open database "/Library/Application Support/com.apple.TCC/TCC.db": authorization denied\n'
    const run = deploy({
      nc: banner,
      sqlite3: { out: "", err: refused, rc: 1 },
    })
    expect({
      rc: run.rc,
      fullDiskAccess: fullDiskAccess.test(run.output),
    }).toEqual({
      rc: 2,
      fullDiskAccess: true,
    })
  })

  // The error macOS 27's sqlite3 printed there for a missing file in that folder, under the
  // database's own name, as after macOS moves it.
  it("shows sqlite3's own error, without recommending full disk access, when the database fails to open for another reason", () => {
    const missing =
      'Error: unable to open database "/Library/Application Support/com.apple.TCC/TCC.db": unable to open database file\n'
    const run = deploy({
      nc: banner,
      sqlite3: { out: "", err: missing, rc: 1 },
    })
    expect({
      rc: run.rc,
      error: run.output.includes("unable to open database file"),
      fullDiskAccess: fullDiskAccess.test(run.output),
    }).toEqual({ rc: 2, error: true, fullDiskAccess: false })
  })
})
