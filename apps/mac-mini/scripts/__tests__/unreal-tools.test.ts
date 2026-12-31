import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
const setUp = [
  "root: xcodebuild -license accept",
  "root: xcodebuild -runFirstLaunch",
  "root: xcode-select --switch Xcode",
]
const everyCall = [
  "admin: brew install --cask epic-games",
  "admin: xip --expand Xcode.xip",
  "root: xcode-select --switch CommandLineTools",
  ...setUp,
  "admin: xcodebuild -downloadComponent MetalToolchain",
]
const finished = ["xcode=27.3", "license", "first-launch", "selected"]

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
/** What is on the Mac, and what a deploy may leave behind of its own work. */
const stateOf = (mac: Mac) => ({
  xcode: installed(mac),
  license: read(mac, "state/license"),
  firstLaunch: read(mac, "state/first-launch"),
  metal: read(mac, "state/metal"),
  selected: path.relative(mac.root, read(mac, "state/selected") ?? ""),
  epic: existsSync(path.join(mac.root, "Applications/Epic Games Launcher.app")),
  leftOver: ["tmp", "home/Library/Caches"].flatMap((place) => {
    const found = path.join(mac.root, place)
    return existsSync(found) ? readdirSync(found) : []
  }),
})
const ready = {
  xcode: "27.3",
  license: "27.3",
  firstLaunch: "27.3",
  metal: "27.3",
  selected: "Applications/Xcode.app/Contents/Developer",
  epic: true,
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

  // Every state of Xcode that a deploy which stopped, or an older deploy, can leave: none, another version or the
  // planned one, and for each what was done for it. An Xcode is only ever selected with its license accepted. The
  // steps for the toolchain, the launcher and a folder that a killed deploy was expanding into do not depend on
  // Xcode's state, so those three alternate over the states.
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
  ].map((state, index) => [
    ...state,
    ...(index % 2 ? ["metal"] : []),
    ...(index % 4 < 2 ? ["epic"] : []),
  ])

  it("finishes the setup from every state a stopped deploy can leave, and then changes nothing", () => {
    expect(starts).toHaveLength(13)
    const macs = Object.fromEntries(
      starts.map((state, index) => {
        const mac = add(`mac${index}`, state, xip)
        if (index % 3 === 0) {
          const half = "home/Library/Caches/mac-mini-xcode/Xcode.app"
          mkdirSync(path.join(mac.root, half), { recursive: true })
        }
        return [`mac${index}`, mac]
      }),
    )
    const first = deployUnrealTools(folder, macs)
    const second = deployUnrealTools(folder, macs)
    starts.forEach((state, index) => {
      const name = `mac${index}`
      const planned = state.includes("xcode=27.3")
      expect({ state, ...first[name], now: stateOf(macs[name]) }).toMatchObject(
        // A deploy that has nothing to expand looks at no folder for it.
        {
          state,
          failed: false,
          message: "",
          now: planned ? { ...ready, leftOver: expect.any(Array) } : ready,
        },
      )
      // The planned Xcode is not installed again, whatever its setup still lacks.
      expect({
        state,
        expanded: first[name].calls.includes(everyCall[1]),
      }).toEqual({ state, expanded: !planned })
      expect({ state, ...second[name] }).toEqual({
        state,
        failed: false,
        changed: 0,
        message: "",
        calls: [],
      })
    })
  })

  // Each step fails once, or the download hangs, and the deploy after it finishes the setup.
  const steps: [string, string, boolean][] = [
    ["Install the Epic Games Launcher", "brew install", false],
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
      macs[`bare${index}`] = add(`bare${index}`, ["epic"], given)
      macs[`older${index}`] = add(`older${index}`, [...older, "epic"], given)
      macs[`done${index}`] = add(
        `done${index}`,
        [...finished, "metal", "epic"],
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

  // A reviewed job that changes something returns only its receipt, so the step that stopped is a note there. The
  // launcher takes a note of these characters only (scripts/bin/home-ops-jobs.md).
  it("leaves the name of the step that stopped as a note for the job's receipt", () => {
    const notes = path.join(folder, "notes")
    layOutArchive(xip, "unsigned", "Xcode.app", "27.3")
    deployUnrealTools(folder, { mac: add("mac", ["epic"], xip) }, { notes })
    expect(readFileSync(notes, "utf8")).toBe(
      "Stopped at - Require Apples own signature on the Xcode archive\n",
    )
  })
})
