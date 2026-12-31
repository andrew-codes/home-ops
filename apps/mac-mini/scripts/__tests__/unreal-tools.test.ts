import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  deployUnrealTools,
  layOutArchive,
  layOutUnrealMac,
  Mac,
} from "../../test-support/unreal-tools-mac"

// Intent (HOO-1600): "installs full Xcode from an .xip file already on the Mac, and the Epic Games Launcher from
// Homebrew cask epic-games", with the Metal toolchain that Unreal Engine compiles shaders with. "Check that Apple
// signed it before expanding it, install it in /Applications, select it with xcode-select, accept its license and do
// its first launch. A second run changes nothing." The real tasks and checks run; the programs of macOS are
// fixtures/unreal-tools-stand-in.sh, whose python3 refuses, as macOS's does, while a selected Xcode has no license.
// Intent (HOO-1611): "installs Pillow and NumPy for the python3 that ... Python tests run there", "Pin both versions",
// "A second run changes nothing". The real venv and pip run, on small packages of those names from a local folder.
const setUp = [
  "root: xcodebuild -license accept",
  "root: xcodebuild -runFirstLaunch",
  "root: xcode-select --switch Xcode",
]
const everyCall = [
  "admin: brew reinstall --cask --force epic-games",
  "admin: xip --expand Xcode.xip",
  "root: xcode-select --switch CommandLineTools",
  ...setUp,
  "admin: xcodebuild -downloadComponent MetalToolchain",
]
const finished = ["xcode=27.3", "license", "first-launch", "selected"]

const launcher = path.join(
  __dirname,
  "../../../../scripts/bin/with-home-ops-secrets",
)

let folder: string
let xip: string
const add = (name: string, state: string[], archive?: string): Mac => {
  const root = path.join(folder, name)
  layOutUnrealMac(root, state)
  return { root, xip: archive }
}
const read = (mac: Mac, file: string) => {
  const found = path.join(mac.root, file)
  return existsSync(found) ? readFileSync(found, "utf8").trim() : undefined
}
const installed = (mac: Mac) =>
  /<string>(.*)<\/string>/.exec(
    read(mac, "Applications/Xcode.app/Contents/Info.plist") ?? "",
  )?.[1]
const python = "home/.local/share/mac-mini/python"
/** The versions of Pillow and NumPy that a script gets, with each path of its Python that leads out of the environment. */
const packages = (mac: Mac) =>
  spawnSync(
    path.join(mac.root, python, "bin/python3"),
    [
      "-B",
      "-c",
      "import os, sys, numpy, PIL.Image; own = os.path.realpath(sys.argv[1]); " +
        "print(PIL.__version__, numpy.__version__, *(p for p in (sys.prefix, PIL.__file__, numpy.__file__) " +
        "if not os.path.realpath(p).startswith(own)))",
      path.join(mac.root, python),
    ],
    { encoding: "utf8" },
  ).stdout?.trim()
/** What is on the Mac, and what a deploy may leave behind of its own work. */
const stateOf = (mac: Mac) => ({
  xcode: installed(mac),
  license: read(mac, "state/license"),
  firstLaunch: read(mac, "state/first-launch"),
  metal: read(mac, "state/metal"),
  selected: path.relative(mac.root, read(mac, "state/selected") ?? ""),
  epic: existsSync(
    path.join(
      mac.root,
      "Applications/Epic Games Launcher.app/Contents/MacOS/EpicGamesLauncher",
    ),
  ),
  packages: packages(mac),
  leftOver: ["tmp", "home/Library/Caches", "Applications"]
    .flatMap((place) => {
      const found = path.join(mac.root, place)
      return existsSync(found) ? readdirSync(found) : []
    })
    .filter((name) => !["Xcode.app", "Epic Games Launcher.app"].includes(name))
    // Where the settings of the account's own pip send its packages and its cache.
    .concat(existsSync(path.join(mac.root, "shared")) ? ["shared"] : []),
})
const ready = {
  xcode: "27.3",
  license: "27.3",
  firstLaunch: "27.3",
  metal: "27.3",
  selected: "Applications/Xcode.app/Contents/Developer",
  epic: true,
  packages: "13.0.0 2.5.5",
  leftOver: [],
}

jest.setTimeout(180_000)
const suite = needsAnsible(describe)
suite("the unreal-tools part", () => {
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "mac-mini-unreal-tools-"))
    xip = path.join(folder, "Xcode.xip")
    layOutArchive(xip, "apple", "Xcode.app", "27.3")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("sets up a Mac that has none of it, and never selects an Xcode that is not ready", () => {
    const mac = add("bare", [], xip)
    const { bare } = deployUnrealTools(folder, { bare: mac })
    expect(bare).toMatchObject({ failed: false, message: "" })
    expect(bare.calls).toEqual(everyCall)
    expect(stateOf(mac)).toEqual(ready)
  })

  // Fifteen chosen states of Xcode that a deploy which stopped, or an older deploy, can leave: none, another version
  // or the planned one, for each what was done for it, and an old Xcode that a killed deploy left moved aside, with and
  // without the new one in its place. An Xcode is only ever selected with its license accepted. The steps for the
  // toolchain, the launcher and the Python environment do not depend on Xcode's state, so those alternate over the
  // states: this does not run every combination of them. The environment has 12: finished, none, what a deploy that
  // stopped, a deploy with other versions or an update of devtools' Python leaves, and packages or a Python from
  // elsewhere.
  const setups = [
    [],
    ["first-launch"],
    ["license"],
    ["license", "selected"],
    ["license", "first-launch"],
    ["license", "first-launch", "selected"],
  ]
  const starts = [
    [],
    ...["xcode=26.1.1", "xcode=27.3"].flatMap((version) =>
      setups.map((setup) => [version, ...setup]),
    ),
    ["replaced=26.1.1"],
    [...finished, "replaced=26.1.1"],
  ].map((state, index) => [
    ...state,
    ...(index % 2 ? ["metal"] : []),
    ...[["epic"], ["epic-gone"], [], ["epic-empty"]][index % 4],
    ...[
      ["python"],
      [],
      ["python-empty"],
      ["python-bare"],
      ["python-half"],
      ["python-older"],
      ["python-unloadable"],
      ["python-gone"],
      ["python-replaced"],
      ["python-outside"],
      ["python-other"],
      ["python-borrowed"],
    ][index % 12],
  ])

  it("finishes the setup from each of 15 states a stopped deploy can leave, and then changes nothing", () => {
    expect(starts).toHaveLength(15)
    const macs = Object.fromEntries(
      starts.map((state, index) => [
        `mac${index}`,
        add(`mac${index}`, state, xip),
      ]),
    )
    const first = deployUnrealTools(folder, macs)
    const second = deployUnrealTools(folder, macs)
    starts.forEach((state, index) => {
      const name = `mac${index}`
      const planned = state.includes("xcode=27.3")
      expect({ state, ...first[name], now: stateOf(macs[name]) }).toMatchObject(
        { state, failed: false, message: "", now: ready },
      )
      // The planned Xcode is not installed again, whatever its setup still lacks, and nor is a launcher that is whole.
      expect({
        state,
        launcher: first[name].calls.includes(everyCall[0]),
        expanded: first[name].calls.includes(everyCall[1]),
      }).toEqual({
        state,
        launcher: !state.includes("epic"),
        expanded: !planned,
      })
      expect({ state, ...second[name] }).toEqual({
        state,
        failed: false,
        changed: 0,
        message: "",
        calls: [],
      })
    })
  })

  // Epic's upgrade installed its new launcher in the account's Applications folder, and the app that the deploy had
  // installed ended in the Trash. A deploy that put the old one back would never come to "a second run changes nothing".
  it("keeps the launcher that Epic's upgrade put in the account's folder, and counts no app in the Trash or of another developer", () => {
    const done = [...finished, "metal", "python"]
    const cases: [string[], boolean][] = [
      [["epic-moved", "epic-trashed"], false],
      [["epic-moved", "finder-info"], false],
      [["epic-trashed"], true],
      [["epic-foreign"], true],
    ]
    const macs = Object.fromEntries(
      cases.map(([launchers], index) => [
        `mac${index}`,
        add(`mac${index}`, [...done, ...launchers]),
      ]),
    )
    const results = deployUnrealTools(folder, macs)
    cases.forEach(([launchers, installs], index) => {
      const mac = macs[`mac${index}`]
      expect({ launchers, ...results[`mac${index}`] }).toEqual({
        launchers,
        failed: false,
        changed: installs ? 1 : 0,
        message: "",
        calls: installs ? [everyCall[0]] : [],
      })
      expect({ launchers, epic: stateOf(mac).epic }).toEqual({
        launchers,
        epic: installs,
      })
      expect({
        launchers,
        trashed: existsSync(
          path.join(mac.root, "home/.Trash/Epic Games Launcher.app"),
        ),
      }).toEqual({ launchers, trashed: launchers.includes("epic-trashed") })
    })
  })

  // Each step fails once, or the download hangs, and the deploy after it finishes the setup.
  const steps: [string, string, boolean][] = [
    ["Install the Epic Games Launcher", "brew reinstall", false],
    ["Expand the Xcode archive", "xip --expand", false],
    ["Put Xcode in the Applications folder", "xcode-select --switch", false],
    ["Accept Xcode's license", "xcodebuild -license", false],
    ["Do Xcode's first launch", "xcodebuild -runFirstLaunch", false],
    [
      "Require the Metal toolchain downloaded in time",
      "xcodebuild -downloadComponent",
      false,
    ],
    [
      "Require the Metal toolchain downloaded in time",
      "xcodebuild -downloadComponent",
      true,
    ],
  ]
  it("names the step that stopped, and the next deploy finishes what is left", () => {
    const macs = Object.fromEntries(
      steps.map(([, command, hangs], index) => {
        const mac = add(`mac${index}`, [], xip)
        writeFileSync(path.join(mac.root, "state/stop-at"), command)
        if (hangs) writeFileSync(path.join(mac.root, "state/hang"), "")
        return [`mac${index}`, mac]
      }),
    )
    // Three seconds for the download that hangs.
    const stopped = deployUnrealTools(folder, macs, { minutes: 0.05 })
    steps.forEach(([step, , hangs], index) => {
      const { failed, message } = stopped[`mac${index}`]
      expect({ step, failed }).toEqual({ step, failed: true })
      expect(message).toContain(`Stopped at: ${step}`)
      if (index >= 5)
        expect(message).toContain(
          hangs
            ? "took more than 0.05 minutes and was stopped. Everything before it is done, so deploy again to try only the download."
            : "The Metal toolchain did not download. Everything before it is done",
        )
      rmSync(path.join(macs[`mac${index}`].root, "state/stop-at"))
    })
    const next = deployUnrealTools(folder, macs)
    steps.forEach(([step], index) => {
      expect({ step, ...next[`mac${index}`] }).toMatchObject({
        step,
        failed: false,
      })
      expect(stateOf(macs[`mac${index}`])).toEqual(ready)
    })
    for (const index of [5, 6])
      expect(next[`mac${index}`].calls).toEqual(everyCall.slice(-1))
  })

  // The Mac has no devtools Python, and pip finds no package of the pinned version. Xcode comes after both.
  it("stops when it cannot make the Python environment or fill it, and the next deploy finishes it", () => {
    const missing: [string, string][] = [
      ["Make the Python environment", "devtools"],
      ["Install Pillow and NumPy", "packages"],
    ]
    const macs = Object.fromEntries(
      missing.map(([, folderName], index) => {
        const mac = add(`mac${index}`, ["epic"], xip)
        const place = path.join(mac.root, folderName)
        renameSync(place, `${place}-gone`)
        return [`mac${index}`, mac]
      }),
    )
    const stopped = deployUnrealTools(folder, macs)
    missing.forEach(([step, folderName], index) => {
      const { failed, message, calls } = stopped[`mac${index}`]
      expect({ step, failed, calls }).toEqual({ step, failed: true, calls: [] })
      expect(message).toContain(`Stopped at: ${step}`)
      const place = path.join(macs[`mac${index}`].root, folderName)
      renameSync(`${place}-gone`, place)
    })
    const next = deployUnrealTools(folder, macs)
    missing.forEach(([step], index) => {
      expect({ step, ...next[`mac${index}`] }).toMatchObject({
        step,
        failed: false,
      })
      expect(stateOf(macs[`mac${index}`])).toEqual(ready)
    })
  })

  // "without changing the Python that macOS or Xcode owns": the deploy makes a Python of its own and removes only that.
  // What a link leads to is not the deploy's. Only the environment is missing here, so no other tool changes.
  it("removes no folder that a link in the environment's place leads to, and changes no other tool", () => {
    const linked: [string, string, boolean][] = [
      ["python", python, false],
      ["python-bare", python, false],
      ["python-bare", path.dirname(python), true],
      ["python-bare", "home/.local/share", true],
      ["python-bare", "home/.local", true],
    ]
    const macs = linked.map(([state, link, refused], index) => {
      const mac = add(`mac${index}`, [...finished, "metal", "epic", state], xip)
      const [place, elsewhere] = [link, "elsewhere"].map((name) =>
        path.join(mac.root, name),
      )
      renameSync(place, elsewhere)
      symlinkSync(elsewhere, place)
      const kept = path.join(realpathSync(path.join(mac.root, python)), "kept")
      writeFileSync(kept, "")
      return { mac, place, kept, refused }
    })
    const results = deployUnrealTools(
      folder,
      Object.fromEntries(macs.map(({ mac }, index) => [`mac${index}`, mac])),
    )
    macs.forEach(({ mac, place, kept, refused }, index) => {
      const { failed, changed, calls, message } = results[`mac${index}`]
      expect({ index, failed, changed, calls }).toEqual({
        index,
        failed: refused,
        changed: refused ? 0 : 2,
        calls: [],
      })
      expect({ index, kept: existsSync(kept) }).toEqual({ index, kept: true })
      expect(lstatSync(place).isSymbolicLink()).toBe(refused)
      if (refused)
        expect(message).toContain("Stopped at: Make the Python environment")
      else expect(stateOf(mac)).toEqual(ready)
    })
  })

  // "check that Apple signed it before expanding it": nothing of an archive that is not the planned Xcode, signed by
  // Apple, reaches the Mac, and the Xcode that is there keeps working.
  it("opens no archive that Apple did not sign, and replaces no Xcode with a version that is not the planned one", () => {
    const archive = (...is: Parameters<typeof layOutArchive>) => {
      layOutArchive(...is)
      return is[0]
    }
    const file = (name: string) => path.join(folder, name)
    const refused: [string | undefined, string, string[]][] = [
      [undefined, "deploy with --xcodeXip=", []],
      [file("gone.xip"), "gone.xip is not on the Mac", []],
      [
        archive(file("a.xip"), "unsigned", "Xcode.app", "27.3"),
        "Apple did not sign",
        [],
      ],
      [
        archive(file("b.xip"), "developer", "Xcode.app", "27.3"),
        "Apple did not sign",
        [],
      ],
      [
        archive(file("c.xip"), "apple", "Xcode.app", "27.4"),
        "holds Xcode 27.4, and this Mac gets Xcode 27.3",
        ["admin: xip --expand c.xip"],
      ],
      [
        archive(file("d.xip"), "apple", "Xcode-beta.app", "27.3"),
        "holds no Xcode.app",
        ["admin: xip --expand d.xip"],
      ],
    ]
    const older = ["xcode=26.1.1", "license", "first-launch", "selected"]
    const macs: Record<string, Mac> = {}
    refused.forEach(([given], index) => {
      const others = ["epic", "python"]
      macs[`bare${index}`] = add(`bare${index}`, others, given)
      macs[`older${index}`] = add(`older${index}`, [...older, ...others], given)
      macs[`done${index}`] = add(
        `done${index}`,
        [...finished, "metal", ...others],
        given,
      )
    })
    const before = Object.fromEntries(
      Object.entries(macs).map(([name, mac]) => [name, stateOf(mac)]),
    )
    const results = deployUnrealTools(folder, macs)
    refused.forEach(([given, reason, calls], index) => {
      for (const name of [`bare${index}`, `older${index}`]) {
        expect({ given, ...results[name] }).toMatchObject({
          given,
          failed: true,
          calls,
        })
        expect(results[name].message).toContain(reason)
      }
      expect({ given, ...results[`done${index}`] }).toEqual({
        given,
        failed: false,
        changed: 0,
        message: "",
        calls: [],
      })
    })
    for (const [name, mac] of Object.entries(macs))
      expect({ name, ...stateOf(mac) }).toEqual({ name, ...before[name] })
  })

  // The archive is a file of the person who runs the deploy, and the Mac works with the Xcode it has. The archive is
  // kept here in the half-expanded Xcode of a deploy that was killed, or that still runs. One of these Macs lost its
  // Xcode to a deploy that was killed between the two moves.
  it("keeps the archive and the old Xcode, still selected, when the new one cannot take its place", () => {
    const older = ["xcode=26.1.1", "license", "first-launch", "selected"]
    const macs = {
      older: add("older", [...older, "metal", "epic", "python"]),
      aside: add("aside", ["replaced=26.1.1", "epic", "python"]),
    }
    const before = stateOf(macs.older)
    const caches = "home/Library/Caches"
    const other = "mac-mini-xcode.other"
    const half = path.join(caches, other, "Xcode.app")
    for (const mac of Object.values(macs)) {
      mkdirSync(path.join(mac.root, half), { recursive: true })
      mac.xip = path.join(mac.root, half, "Xcode.xip")
      layOutArchive(mac.xip, "apple", "Xcode.app", "27.3")
      writeFileSync(
        path.join(mac.root, "state/stop-at"),
        `mv ${path.join(mac.root, caches, "mac-mini-xcode.")}`,
      )
    }
    const leftOver = [other]
    const stopped = deployUnrealTools(folder, macs)
    for (const [name, mac] of Object.entries(macs)) {
      expect({ name, ...stopped[name] }).toMatchObject({ name, failed: true })
      expect(stopped[name].message).toContain(
        "Stopped at: Put Xcode in the Applications folder",
      )
      expect(readdirSync(path.join(mac.root, half))).toEqual(["Xcode.xip"])
      rmSync(path.join(mac.root, "state/stop-at"))
    }
    expect(stateOf(macs.older)).toEqual({ ...before, leftOver })
    expect(stateOf(macs.aside)).toMatchObject({ xcode: "26.1.1", leftOver })
    const next = deployUnrealTools(folder, macs)
    for (const [name, mac] of Object.entries(macs)) {
      expect({ name, ...next[name] }).toMatchObject({ name, failed: false })
      expect(stateOf(mac)).toEqual({ ...ready, leftOver })
      expect(readdirSync(path.join(mac.root, half))).toEqual(["Xcode.xip"])
    }
  })

  // Everything in an app goes with it, and so does everything in a Python environment that is made new, so a deploy
  // that would remove the folder which holds its archive, or a link on the way to it, stops before it changes anything,
  // wherever the path it is given seems to lead. It keeps one that is as it should be, and then both can lie in there.
  it("removes no app and no Python environment that holds the archive or a link to it, also when a link leads there", () => {
    const done = [...finished, "metal", "python"]
    const held: [string, string[], boolean][] = [
      ["Xcode.app", ["xcode=26.1.1", "epic", "python"], true],
      [".Xcode.app.replaced", ["replaced=26.1.1", "epic", "python"], true],
      [".Xcode.app.replaced", [...done, "replaced=26.1.1", "epic"], true],
      ["Epic Games Launcher.app", [...done, "epic-empty"], true],
      ["Xcode.app", [...done, "epic"], false],
      [`../${python}`, [...finished, "metal", "epic", "python-bare"], true],
      [`../${python}`, [...done, "epic"], false],
    ]
    const macs = held.flatMap(([app, state, refused], index) =>
      ["folder", "file", "outward"].map((link) => {
        const name = `${link}${index}`
        const mac = add(name, state)
        const inside = path.join(mac.root, "Applications", app, "Xcode.xip")
        const archive =
          link === "outward" ? path.join(mac.root, "Xcode.xip") : inside
        layOutArchive(archive, "apple", "Xcode.app", "27.3")
        if (link === "outward") symlinkSync(archive, inside)
        const given = path.join(
          mac.root,
          link === "folder" ? "a/Xcode.xip" : "a.xip",
        )
        if (link === "folder")
          symlinkSync(path.dirname(inside), path.dirname(given))
        else symlinkSync(inside, given)
        mac.xip = given
        return { name, mac, given, app, refused, before: stateOf(mac) }
      }),
    )
    const results = deployUnrealTools(
      folder,
      Object.fromEntries(macs.map(({ name, mac }) => [name, mac])),
    )
    for (const { name, mac, given, app, refused, before } of macs) {
      expect({ name, app, ...results[name] }).toMatchObject({
        name,
        app,
        failed: refused,
        changed: 0,
        calls: [],
      })
      if (refused)
        expect(results[name].message).toContain(
          "Stopped at: Require the Xcode archive outside the folders",
        )
      expect({ name, ...stateOf(mac) }).toEqual({ name, ...before })
      expect({ name, kept: existsSync(given) }).toEqual({ name, kept: true })
    }
  })

  // The command line tools run git, clang and python3 while Xcode is replaced, Ansible's own python3 with them. A
  // selected Xcode answers for them, so both deploys look for the tools themselves: the part stops before it touches
  // Xcode, and the full deploy installs them.
  it.each([
    ["without the command line tools", "no-command-line-tools"],
    ["whose command line tools have a broken python3", "broken-python"],
  ])(
    "replaces no Xcode on a Mac %s, which the full deploy installs",
    (_, tool) => {
      const older = ["xcode=26.1.1", "license", "first-launch", "selected"]
      const mac = add("mac", [...older, "epic", "python", tool], xip)
      const before = stateOf(mac)
      const refused = deployUnrealTools(folder, { mac }).mac
      expect(refused).toMatchObject({ failed: true, calls: [] })
      expect(refused.message).toContain("Stopped at: Require the command line")
      expect(stateOf(mac)).toEqual(before)
      const tools = { commandLineTools: true }
      expect(deployUnrealTools(folder, { mac }, tools).mac.calls).toEqual([
        "root: softwareupdate -i Command Line Tools for Xcode 27.3-27.3",
      ])
      expect(deployUnrealTools(folder, { mac }, tools).mac.calls).toEqual([])
      expect(deployUnrealTools(folder, { mac }).mac.failed).toBe(false)
      expect(stateOf(mac)).toEqual(ready)
    },
  )

  // A reviewed job that changes something returns only its receipt, so what a run found, did and stopped at are notes
  // there. The launcher takes a note of these characters only (scripts/bin/home-ops-jobs.md).
  it("leaves the step that stopped, the Xcode before and after, and what changed as notes for the job's receipt", () => {
    const older = ["xcode=26.1.1", "license", "first-launch", "selected"]
    const mac = add("mac", [...older, "epic", "python"], xip)
    const deploy = () => {
      const notes = path.join(folder, "notes")
      rmSync(notes, { force: true })
      deployUnrealTools(folder, { mac }, { notes })
      return readFileSync(notes, "utf8").trimEnd().split("\n")
    }
    const reading = (version: string) =>
      `Xcode ${version} (folder ${statSync(path.join(mac.root, "Applications/Xcode.app")).ino}), selected Xcode-app`
    const old = reading("26-1-1")

    layOutArchive(xip, "unsigned", "Xcode.app", "27.3")
    expect(deploy()).toEqual([
      "Stopped at - Require Apples own signature on the Xcode archive",
      `Before - ${old}`,
      `After - ${old}`,
      "Changed - nothing",
    ])
    // Without the launcher and the Python environment every step has work, which makes the longest note.
    for (const gone of ["Applications/Epic Games Launcher.app", python])
      rmSync(path.join(mac.root, gone), { recursive: true })
    layOutArchive(xip, "apple", "Xcode.app", "27.3")
    const all = deploy()
    expect(all).toEqual([
      `Before - ${old}`,
      `After - ${reading("27-3")}`,
      "Changed - Epic launcher, Python, Xcode, license, first launch, selection, old Xcode removed, Metal",
    ])
    const taken = /^NOTE = re\.compile\(r'(.+)'\)$/m.exec(
      readFileSync(launcher, "utf8"),
    )
    for (const note of all) expect(note).toMatch(RegExp(`^${taken?.[1]}$`))
    expect(deploy()).toEqual([
      `Before - ${reading("27-3")}`,
      `After - ${reading("27-3")}`,
      "Changed - nothing",
    ])
    // A deploy that was killed after it selected the new Xcode left the old one aside.
    mkdirSync(path.join(mac.root, "Applications/.Xcode.app.replaced"))
    expect(deploy()).toEqual([
      `Before - ${reading("27-3")}`,
      `After - ${reading("27-3")}`,
      "Changed - old Xcode removed",
    ])
    // Someone selected an Xcode by hand and did not accept its license, so python3 starts no task on this Mac.
    rmSync(path.join(mac.root, "state/license"))
    expect(deploy()).toEqual([
      "Stopped at - Require the Xcode archive outside the folders this deploy removes",
      "Before - unknown",
      "After - unknown",
      "Changed - nothing",
    ])
  })
})
