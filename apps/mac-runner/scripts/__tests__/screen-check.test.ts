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
import healthy from "./fixtures/healthy-readings.json"

// Intent: the captain's Screen Sharing request, and the live finding that Screen Sharing turned on
// from the command line signs a viewer in and then shows nothing. The deploy must stop with the
// clicks that give Screen Sharing the screen, and go on once it has it. The real tasks run against
// a stand-in nc and sqlite3 that print what the Mac mini printed.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "screen-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

type Printed = { out: string; err?: string; rc?: number }
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
const standIn = ({ out, err = "", rc = 0 }: Printed) =>
  `#!/bin/sh\nprintf '%s' ${quote(out)}\nprintf '%s' ${quote(err)} >&2\nexit ${rc}\n`

const deploy = (mac: { nc: Printed; sqlite3: Printed }) => {
  const root = mkdtempSync(path.join(tmpdir(), "screen-check-test-"))
  try {
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    for (const [name, printed] of Object.entries(mac)) {
      writeFileSync(path.join(bin, name), standIn(printed))
      chmodSync(path.join(bin, name), 0o755)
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

// What the Mac mini printed: its RFB banner, and the privacy database's grants to Screen Sharing.
const banner = { out: "RFB 003.889\n" }
const granted = { out: healthy.screen_permission.out }
const withheld = { out: "" }
const clicks = /Switch Screen Sharing off if it is on, then on again/

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("the deploy's Screen Sharing check", () => {
  it("goes on when Screen Sharing answers and may show the screen", () => {
    const run = deploy({ nc: banner, sqlite3: granted })
    expect({ rc: run.rc, clicks: clicks.test(run.output) }).toEqual({
      rc: 0,
      clicks: false,
    })
  })

  it("stops with the clicks while macOS keeps the screen from Screen Sharing", () => {
    const run = deploy({ nc: banner, sqlite3: withheld })
    expect({ rc: run.rc, clicks: clicks.test(run.output) }).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  it("stops with the clicks when Screen Sharing is off", () => {
    const run = deploy({ nc: { out: "", rc: 1 }, sqlite3: granted })
    expect({ rc: run.rc, clicks: clicks.test(run.output) }).toEqual({
      rc: 2,
      clicks: true,
    })
  })

  it("names Remote Login's full disk access when the privacy database cannot be read", () => {
    const run = deploy({
      nc: banner,
      sqlite3: {
        out: "",
        err: 'Error: unable to open database "/Users/andrew/Library/Application Support/com.apple.TCC/TCC.db": unable to open database file\n',
        rc: 1,
      },
    })
    expect(run.rc).toBe(2)
    expect(run.output).toMatch(/Allow full disk access for remote users/)
  })
})
