import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import {
  crewToolsEnvironment,
  deployCrewTools,
  inheritedCache,
  itemFile,
} from "../../test-support/crew-tools-mac"
import {
  layOutUnrealMac,
  unrealToolsVars,
} from "../../test-support/unreal-tools-mac"
import healthy from "./fixtures/healthy-readings.json"
import sshdPolicies from "./fixtures/sshd-policy-readings.json"
import sudoPolicies from "./fixtures/sudo-policy-readings.json"

type Reading = { out: string; rc?: number }

const playbook = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "deployment",
  "verify.yml",
)
const crewToolsStandIn = path.join(
  __dirname,
  "fixtures",
  "crew-tools-stand-in.sh",
)

// The play reads the Mac through shell commands. Here each command prints a recorded reading
// instead, so the play's own PASS and FAIL logic runs on realistic output without a Mac.
const operatorKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOPERATORKEYONEXXXXXXXXXXXXXXXXXXXXXXXXXXXX firstmate"
/** The command that the play itself runs for one of its readings. */
const ownProbe = (name: string) =>
  new RegExp(`^ {6}${name}: "?(.*?)"?$`, "m").exec(
    readFileSync(playbook, "utf8"),
  )?.[1] ?? "exit 64"
const verify = (
  readings: Record<string, Reading | string>,
  expectedKeys: string[] = [operatorKey],
  crewTools?: {
    missing?: string[]
    present?: string[]
    vars?: Record<string, unknown>
  },
  unrealMac?: string[],
) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-mini-verify-"))
  try {
    const probes = Object.fromEntries(
      Object.entries(readings).map(([name, reading]) => {
        if (typeof reading === "string") return [name, reading]
        const { out, rc = 0 } = reading
        return [name, `printf '%s' '${out.replace(/'/g, `'\\''`)}'; exit ${rc}`]
      }),
    )
    // The crew tools' own checks run against stand-in programs, and only in the tests that read their rows.
    if (crewTools) {
      execFileSync(crewToolsStandIn, ["setup", directory])
      // The part itself puts the tools in place, so verify reads what a deploy leaves.
      expect(deployCrewTools(directory).status).toBe(0)
      writeFileSync(path.join(directory, "state", "calls"), "")
      for (const file of crewTools.missing ?? [])
        rmSync(path.join(directory, file), { recursive: true })
      for (const file of crewTools.present ?? [])
        writeFileSync(path.join(directory, file), "")
    }
    // The checks of what Unreal Engine needs run on a stand-in Mac in the state `unrealMac` names.
    if (unrealMac) layOutUnrealMac(directory, unrealMac)
    // Folders too: Corepack leaves an empty one when it may not download.
    const homeEntries = () =>
      crewTools
        ? readdirSync(path.join(directory, "home"), {
            recursive: true,
            encoding: "utf8",
          }).filter((entry) => !entry.startsWith(".ansible"))
        : []
    const homeBefore = homeEntries()
    const vars = path.join(directory, "vars.json")
    writeFileSync(
      vars,
      JSON.stringify({
        probes,
        admin_username: "andrew",
        admin_ssh_public_keys: expectedKeys,
        // The tailnet address is reached only from a computer on the tailnet, which a test is not.
        tailnet_check_from_here: false,
        ...(crewTools
          ? {
              crew_tools_shell: path.join(directory, "shell"),
              ...crewTools.vars,
            }
          : { crew_tools: [] }),
        ...(unrealMac
          ? {
              ...unrealToolsVars(directory),
              // The other rows name the real account's folder.
              admin_home: undefined,
              ansible_python_interpreter: path.join(directory, "python3"),
            }
          : { unreal_tools: {} }),
      }),
    )
    const run = spawnSync(
      "ansible-playbook",
      [
        "--connection",
        "local",
        "--inventory",
        "localhost,",
        "--extra-vars",
        `@${vars}`,
        playbook,
      ],
      {
        encoding: "utf8",
        env: crewTools
          ? crewToolsEnvironment(directory)
          : { ...process.env, ANSIBLE_NOCOLOR: "1", ANSIBLE_FORCE_COLOR: "0" },
      },
    )
    const lines = [
      ...run.stdout.matchAll(/"msg": "(PASS|FAIL) - ([^"]*)"/g),
    ].map((match) => ({
      verdict: match[1],
      name: match[2].replace(/\\"/g, '"'),
    }))
    return {
      status: run.status,
      lines,
      output: run.stdout + run.stderr,
      crewToolCalls: crewTools
        ? readFileSync(path.join(directory, "state", "calls"), "utf8")
        : "",
      homeBefore,
      homeAfter: homeEntries(),
      wroteInheritedCache: existsSync(path.join(directory, inheritedCache)),
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

jest.setTimeout(180_000)

const readings = healthy as Record<string, Reading>
const failing = (lines: { verdict: string; name: string }[]) =>
  lines.filter((line) => line.verdict === "FAIL").map((line) => line.name)

const sudoersRow =
  "one sudoers file of this deploy (90-mac-mini-admin), owned by root and read-only, and nothing else in the sudo policy lets andrew skip the password"

// Typed from the captain's list of what the Mac must be, so a deleted check shows up here.
const expectedItems = [
  "andrew has passwordless sudo",
  sudoersRow,
  "SSH takes keys only (no password, no keyboard-interactive, no root)",
  "Remote Login is on",
  "authorized_keys holds the operator's keys, and no other",
  "the names are Mac mini and mac-mini",
  "the Mac never sleeps and restarts after a power cut",
  "FileVault is off",
  "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
  "the Xcode command line tools are installed and compile",
  "/Users/andrew is closed to other accounts (mode 700)",
  "Homebrew is installed",
  "1Password CLI (op) returns a version",
  "devtools is applied",
  "andrew runs devtools' Node.js",
  "andrew runs devtools' Python",
  "andrew runs devtools' Go",
  "Infinitary is installed and its signature holds (not joined to a first mate)",
  "the CI accounts backroom-ci and c4-ci are gone, with their homes",
  "no start-up item, automatic login or staging folder is left from the CI accounts",
  "nothing is left under the name from before the rename (mac-runner)",
  "automatic login is andrew, and no other account signs in by itself",
  "the stored automatic sign-in password is there, so the Mac signs andrew in by itself after a restart",
  "andrew's screen lock is off, so the desktop opens with no password (the lock delay macOS reads)",
  "only andrew may use SSH",
  "andrew runs Packer, QEMU, xz and swtpm",
  "Homebrew's tools for backroom's builds are installed (Brewfile satisfied)",
  "Tailscale is Homebrew's formula, started at boot by a root LaunchDaemon",
  "Tailscale is current: Homebrew has no newer formula, and the daemon runs that version",
  "the Mac is joined to the tailnet as mac-mini, untagged, with no key expiry",
  "the daily Tailscale update is installed and loaded",
  "Screen Sharing answers on port 5900",
  "macOS lets Screen Sharing read the screen and take clicks",
  "only andrew may share the screen",
  "Corepack 0.37.0 answers",
  "Yarn is the release a project names, and Yarn 4 outside a project",
  "pnpm is the release a project names, and pnpm 11 outside a project",
  "goimports is on the path and adds a missing import",
  "Cypress 16.1.0's browser starts",
  "Playwright 1.62.1's Chromium and WebKit draw a page, and its FFmpeg starts",
  "Docker Desktop opens when the admin signs in",
  "Docker Desktop's engine answers",
  "the Epic Games Launcher is installed",
  "the Python for an Unreal project's scripts imports Pillow 13.0.0 and NumPy 2.5.5",
  "no Xcode that a deploy replaced is left",
  "Xcode 27.3 is installed and selected, with its license accepted and its first launch done",
  "Xcode's Metal compiler builds a shader",
]
const everyUnrealTool = [
  "xcode=27.3",
  "license",
  "first-launch",
  "selected",
  "metal",
  "epic",
  "python",
]

// Intent: the captain's "Done when verify prints PASS for every item".
const suite = needsAnsible(describe)
suite("verify.yml", () => {
  it("prints PASS for every item on a healthy Mac and exits 0", () => {
    const { status, lines, output } = verify(
      readings,
      undefined,
      { missing: [] },
      everyUnrealTool,
    )
    expect({
      status,
      failing: failing(lines),
      output: status === 0 ? "" : output,
    }).toEqual({
      status: 0,
      failing: [],
      output: "",
    })
    expect(lines.map((line) => line.name)).toEqual(expectedItems)
  })

  // Intent: every key already allowed stays, and the check for the operator's keys, and no other,
  // expects exactly the old list plus the added key.
  describe("authorized_keys", () => {
    const keyItem = "authorized_keys holds the operator's keys, and no other"
    const oldKey = operatorKey
    const addedKey =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIADDEDKEYTWOXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX firstmate"
    const withKeys = (...keys: string[]) => ({
      ...readings,
      authorized_keys: { out: keys.join("\n") + "\n" },
    })

    it("passes when the Mac holds the old list plus the added key", () => {
      const { lines } = verify(withKeys(oldKey, addedKey), [oldKey, addedKey])
      expect(failing(lines)).toEqual([])
    })

    it("fails when the Mac still holds only the old list", () => {
      const { lines } = verify(withKeys(oldKey), [oldKey, addedKey])
      expect(failing(lines)).toEqual([keyItem])
    })

    it("fails when the Mac holds a key outside the expected list", () => {
      const { lines } = verify(withKeys(oldKey, addedKey), [oldKey])
      expect(failing(lines)).toEqual([keyItem])
    })

    // Intent: "keep the new keys through Mac mini deploys": the line keeps its limits on disk.
    it("passes the file the SSH tasks write, firstmate's line and its limits kept", () => {
      const line = `restrict,from="10.2.0.70" ${addedKey} home-ops-firstmate:mac-mini`
      const home = mkdtempSync(path.join(tmpdir(), "mac-mini-home-"))
      try {
        const play = path.join(home, "ssh-play.yml")
        const tasks = path.join(playbook, "..", "tasks", "ssh.yml")
        writeFileSync(
          play,
          JSON.stringify([
            {
              hosts: "localhost",
              gather_facts: false,
              tasks: [{ "ansible.builtin.import_tasks": tasks }],
            },
          ]),
        )
        // The tag keeps the run to the key file: the tasks after it change this computer's own SSH policy.
        const run = spawnSync("ansible-playbook", [
          "--tags",
          "authorized_keys",
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          JSON.stringify({
            admin_home: home,
            admin_username: userInfo().username,
            admin_ssh_public_keys: [oldKey, line],
          }),
          play,
        ])
        expect({ status: run.status, output: `${run.stdout}` }).toMatchObject({
          status: 0,
        })
        const written = readFileSync(
          path.join(home, ".ssh", "authorized_keys"),
          "utf8",
        )

        expect(written).toBe(`${oldKey}\n${line}\n`)
        const { lines } = verify(
          { ...readings, authorized_keys: { out: written } },
          [oldKey, line],
        )
        expect(failing(lines)).toEqual([])
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  })

  // Intent: "no sleep" and "restart after a power cut".
  it("fails the sleep item when the Mac sleeps after ten minutes", () => {
    const power = readings.power.out.replace(
      / sleep {16}0 \(sleep prevented by powerd\)/,
      " sleep                10",
    )
    const { status, lines } = verify({ ...readings, power: { out: power } })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([
      "the Mac never sleeps and restarts after a power cut",
    ])
  })

  // Intent: "key-only SSH", for the connection the deploy itself makes: a Match block that lets the
  // admin or root sign in another way fails, and so does a reading that has no connection to judge.
  // Each reading is `sshd -T -C` from OpenSSH 10.6 with the deploy's settings and the Match block the
  // reading is named for; the healthy reading is the same with no Match block.
  it.each(Object.entries(sshdPolicies))(
    "fails the SSH item when sshd for this connection reads as %s",
    (_name, policy) => {
      const { status, lines } = verify({ ...readings, password_ssh: policy })
      expect(status).not.toBe(0)
      expect(failing(lines)).toEqual([
        "SSH takes keys only (no password, no keyboard-interactive, no root)",
      ])
    },
  )

  // Intent: devtools' nix-darwin writes its own sudoers file on the real Mac; it is not a second file of this deploy.
  it("passes with the sudoers file nix-darwin adds", () => {
    const { status, lines } = verify({
      ...readings,
      sudoers_files: {
        out: "10-nix-darwin-extra-config\n90-mac-mini-admin\n",
      },
    })
    expect({
      status,
      sudoers: lines.find((line) => line.name === sudoersRow)?.verdict,
    }).toEqual({ status: 0, sudoers: "PASS" })
  })

  // Intent: "one sudoers file": removing it must end passwordless sudo, so no
  // other part of the policy (/etc/sudoers, nix-darwin's file, a file any of them includes) may grant a
  // rule without a password or switch authentication off, and a policy that cannot be read cannot be
  // judged. Each reading is `sudo -n -l -U andrew` from sudo 1.9.17, the version macOS 27 ships, with macOS's own
  // /etc/sudoers, nix-darwin's file and the deploy's file, plus the change the reading is named for.
  it.each(Object.entries(sudoPolicies))(
    "fails when the sudo policy reads as %s",
    (_name, policy) => {
      const { status, lines } = verify({ ...readings, sudo_policy: policy })
      expect(status).not.toBe(0)
      expect(failing(lines)).toEqual([sudoersRow])
    },
  )

  // Intent: "one sudoers file": the deploy's file must be the one sudo reads, and
  // the policy without it, judged in a copy, must leave no way past the password. Each reading is what
  // files/sudo-policy-without.sh prints for it (sudo-policy.test.ts runs the script itself).
  it.each([
    [
      "sudo does not read the deploy's file",
      "deploy-file-read=no\nremaining-parses=yes\n",
      0,
    ],
    [
      "the copy does not reproduce the policy",
      "deploy-file-read=yes\nremaining-parses=no\n",
      0,
    ],
    [
      "another file grants a rule without a password",
      "deploy-file-read=yes\nremaining-parses=yes\nskip=/private/etc/sudoers.d/91-extra:1\n",
      0,
    ],
    ["the script could not read the policy", "", 1],
  ])("fails when %s", (_name, out, rc) => {
    const { status, lines } = verify({
      ...readings,
      sudo_without_deploy: { out, rc },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([sudoersRow])
  })

  // Intent: "one sudoers file".
  it("fails when a second sudoers file exists", () => {
    const { status, lines } = verify({
      ...readings,
      sudoers_files: { out: "90-mac-mini-admin\n91-extra\n" },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([sudoersRow])
  })

  // Intent: "The installation of devtools, infinitary, runtimes, etc. need to be deployed": the admin's
  // runtimes are devtools' own, and the command line tools build a program. Each reading is the probe's
  // real output on a Mac where that runtime is missing, or answers from the system or another install
  // (Homebrew's formula, the go.dev installer), or where the program does not build.
  it.each([
    ["andrew runs devtools' Node.js", "admin_node", { out: "", rc: 1 }],
    [
      "andrew runs devtools' Node.js",
      "admin_node",
      { out: "/opt/homebrew/bin/node\n2\n" },
    ],
    [
      "andrew runs devtools' Python",
      "admin_python",
      { out: "/usr/bin/python3\n2\n" },
    ],
    [
      "andrew runs devtools' Python",
      "admin_python",
      { out: "/opt/homebrew/bin/python3\n2\n" },
    ],
    ["andrew runs devtools' Go", "admin_go", { out: "", rc: 1 }],
    [
      "andrew runs devtools' Go",
      "admin_go",
      { out: "/usr/local/go/bin/go\ngo version go1.26.10 darwin/arm64\n" },
    ],
    [
      "the Xcode command line tools are installed and compile",
      "clt_works",
      { out: "", rc: 1 },
    ],
    // What `clang --version` prints: the tools answer, but nothing was built and run.
    [
      "the Xcode command line tools are installed and compile",
      "clt_works",
      {
        out: "Apple clang version 21.0.0 (clang-2100.0.123.102)\nTarget: arm64-apple-darwin27.3.1\n",
      },
    ],
  ])("fails %s when %s reads %j", (row, probe, reading) => {
    const { status, lines } = verify({ ...readings, [probe]: reading })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([row])
  })

  // The CLI rollout requires FAIL for a missing command or one that reports no version.
  it.each([
    { out: "", rc: 127 },
    { out: " \n", rc: 0 },
  ])("fails the CLI check for %j", (op_version) => {
    const { status, lines } = verify({ ...readings, op_version })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["1Password CLI (op) returns a version"])
  })

  // Intent (HOO-1160): the deployment checks the tools crew tasks need, and names each one that is missing.
  // The README says verify changes nothing, so a release Corepack does not hold fails its row and stays absent,
  // and the home keeps the files and folders it had.
  it("fails the row of each crew tool that is missing and no other, and leaves the home as it was", () => {
    const run = verify(readings, undefined, {
      missing: [
        "home/.cache/node/corepack/v1/yarn/4.16.0",
        "home/.local/bin/pnpm",
        "state/browsers/webkit",
        "state/docker-running",
      ],
    })
    const { status, lines, crewToolCalls, homeBefore, homeAfter } = run
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual([
      "Yarn is the release a project names, and Yarn 4 outside a project",
      "pnpm is the release a project names, and pnpm 11 outside a project",
      "Playwright 1.62.1's Chromium and WebKit draw a page, and its FFmpeg starts",
      "Docker Desktop's engine answers",
    ])
    expect(crewToolCalls).toBe("")
    expect(homeAfter).toEqual(homeBefore)
    expect(run.wroteInheritedCache).toBe(false)
  })

  // Intent (HOO-1600): verify names each thing Unreal Engine needs that the Mac lacks, "a verify row that compiles a
  // tiny Metal file" among them. The compiler runs only from an Xcode that is selected.
  const launcherRow = expectedItems.at(-5)
  // HOO-1611: "mac-mini:verify gets a row that imports both".
  const pythonRow = expectedItems.at(-4)
  const replacedRow = expectedItems.at(-3)
  const xcodeRow = expectedItems.at(-2)
  const metalRow = expectedItems.at(-1)
  it.each([
    ["the launcher", ["epic"], [launcherRow]],
    ["Pillow and NumPy", ["python"], [pythonRow]],
    ["the Metal toolchain", ["metal"], [metalRow]],
    ["Xcode's first launch", ["first-launch"], [xcodeRow]],
    ["Xcode's selection", ["selected"], [xcodeRow, metalRow]],
  ])("fails the rows for %s when it is missing", (_, missing, rows) => {
    const { status, lines } = verify(
      readings,
      undefined,
      undefined,
      everyUnrealTool.filter((word) => !missing.includes(word)),
    )
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(rows)
  })

  // HOO-1611: "A second run changes nothing". The next deploy removes this Xcode, so verify does not pass before that.
  it.each(["replaced=26.1.1", "replaced-gone"])(
    "fails the row for an Xcode that a deploy moved aside and did not remove (%s)",
    (left) => {
      const { lines } = verify(readings, undefined, undefined, [
        ...everyUnrealTool,
        left,
      ])
      expect(failing(lines)).toEqual([replacedRow])
    },
  )

  // Homebrew can list the launcher while its app folder is empty.
  it("fails the launcher's row when its app has no program", () => {
    const { lines } = verify(readings, undefined, undefined, [
      ...everyUnrealTool.filter((word) => word !== "epic"),
      "epic-empty",
    ])
    expect(failing(lines)).toEqual([launcherRow])
  })

  // A selected Xcode answers `xcode-select -p` and compiles, so the row for the command line tools must look at them.
  it.each([
    ["passes", [], []],
    [
      "fails",
      ["no-command-line-tools"],
      ["the Xcode command line tools are installed and compile"],
    ],
  ])(
    "%s the command line tools by their own answer while Xcode is selected",
    (_, words, rows) => {
      const { lines } = verify(
        { ...readings, clt: ownProbe("clt"), clt_works: ownProbe("clt_works") },
        undefined,
        undefined,
        [...everyUnrealTool, ...words],
      )
      expect(failing(lines)).toEqual(rows)
    },
  )

  it("fails Xcode's row when another version is installed", () => {
    const { lines } = verify(readings, undefined, undefined, [
      "xcode=26.1.1",
      ...everyUnrealTool.slice(1),
    ])
    expect(failing(lines)).toEqual([xcodeRow])
  })

  // Intent (HOO-1160): Docker Desktop opens at each sign-in, so a running engine must not hide an item that
  // launchd does not hold, a file that is gone, or an item that is, or can be, off for the next sign-in.
  it.each([
    ["launchd does not hold it", { missing: ["state/loaded-item"] }],
    ["its file is gone", { missing: [itemFile] }],
    ["it is turned off", { present: ["state/turned-off"] }],
    [
      "launchd does not say whether it is off",
      { present: ["state/off-list-unreadable"] },
    ],
  ])(
    "fails the start-up item's row, and not the engine's, when %s",
    (_, change) => {
      expect(failing(verify(readings, undefined, change).lines)).toEqual([
        "Docker Desktop opens when the admin signs in",
      ])
    },
  )

  // Intent (HOO-1160): Playwright's Firefox never answered on this macOS, so a check that hangs is ended, and it
  // leaves no folder behind on each run.
  it("ends a check that never answers and removes its folder", () => {
    const { status, lines, crewToolCalls } = verify(readings, undefined, {
      missing: [],
      vars: {
        crew_tools_check_seconds: 1,
        crew_tools: [
          {
            name: "a browser that hangs",
            check: 'pwd > "$CREW_TOOLS_STAND_IN/calls"; sleep 60',
          },
        ],
      },
    })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["a browser that hangs"])
    expect(crewToolCalls).toMatch(/^\//)
    expect(existsSync(crewToolCalls.trim())).toBe(false)
  })

  // Intent: the captain's Screen Sharing request.
  it("fails when nothing answers on the Screen Sharing port", () => {
    const { status, lines } = verify({ ...readings, screen_port: { out: "" } })
    expect(status).not.toBe(0)
    expect(failing(lines)).toEqual(["Screen Sharing answers on port 5900"])
  })

  // Intent: the live finding that Screen Sharing turned on from the command line answers on port
  // 5900, signs a viewer in and shows nothing: verify must fail unless macOS grants it both the
  // screen and clicks, and when it cannot read the privacy database. The readings are what the
  // query prints with neither grant, as on the Mac mini before the switch, and with either alone.
  // Intent: the captain's answer on the deploy card (HOO-981): andrew's screen lock is off, so verify fails
  // while macOS's own status reads the lock as immediate, and passes once it reads the delay as off.
  it("fails while andrew's screen lock is on", () => {
    expect(
      failing(
        verify({
          ...readings,
          screen_lock: { out: "screenLock delay is immediate\n" },
        }).lines,
      ),
    ).toEqual([
      "andrew's screen lock is off, so the desktop opens with no password (the lock delay macOS reads)",
    ])
  })

  it("fails while macOS withholds either grant from Screen Sharing, or its grants cannot be read", () => {
    const row = "macOS lets Screen Sharing read the screen and take clicks"
    for (const reading of [
      { out: "" },
      { out: "kTCCServiceScreenCapture\n" },
      { out: "kTCCServicePostEvent\n" },
      { out: "", rc: 1 },
    ]) {
      expect(
        failing(verify({ ...readings, screen_permission: reading }).lines),
      ).toEqual([row])
    }
  })

  // Intent: "verify prints PASS for every item": a skipped devtools or an unreadable access list is no PASS.
  it("fails when devtools is not applied", () => {
    const { lines } = verify({
      ...readings,
      devtools: { out: "", rc: 1 },
      infinitary: { out: "", rc: 1 },
    })
    expect(failing(lines)).toEqual([
      "devtools is applied",
      "Infinitary is installed and its signature holds (not joined to a first mate)",
    ])
  })

  it("fails when the SSH access list does not exist, so every account may sign in", () => {
    const { lines } = verify({ ...readings, ssh_group: { out: "", rc: 56 } })
    expect(failing(lines)).toEqual(["only andrew may use SSH"])
  })

  it("fails when another account or a nested group is in the SSH access list", () => {
    const another = verify({
      ...readings,
      ssh_group: {
        out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59 UUID-OF-guest\nGroupMembership: andrew guest\n",
      },
    })
    expect(failing(another.lines)).toEqual(["only andrew may use SSH"])
    const nested = verify({
      ...readings,
      ssh_group: {
        out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59\nGroupMembership: andrew\nNestedGroups: ABCDEF01-2345-6789-ABCD-EF0123456780\n",
      },
    })
    expect(failing(nested.lines)).toEqual(["only andrew may use SSH"])
  })

  // Intent: both access lists restrict sign-in to the admin, also against a user kept only as a UUID,
  // which the member names do not show, and a member on a wrapped line of a long list.
  it("fails when an account is in the member UUID list only, or on a wrapped line", () => {
    const admin = "6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59"
    const hidden = verify({
      ...readings,
      ssh_group: {
        out: `GroupMembers: ${admin} 11111111-2222-3333-4444-555555555555\nGroupMembership: andrew\n`,
      },
    })
    expect(failing(hidden.lines)).toEqual(["only andrew may use SSH"])
    const wrapped = verify({
      ...readings,
      screen_group: {
        out: `GroupMembers: ${admin}\nGroupMembership: andrew\n guest\n`,
      },
    })
    expect(failing(wrapped.lines)).toEqual(["only andrew may share the screen"])
    const noUuid = verify({
      ...readings,
      ssh_group: { out: "GroupMembership: andrew\n" },
    })
    expect(failing(noUuid.lines)).toEqual(["only andrew may use SSH"])
  })

  it("fails when the Screen Sharing list cannot be read or holds a nested group", () => {
    expect(
      failing(verify({ ...readings, screen_group: { out: "", rc: 56 } }).lines),
    ).toEqual(["only andrew may share the screen"])
    const nested = verify({
      ...readings,
      screen_group: {
        out: "GroupMembers: 6E4A0D21-7B13-4C5E-9A88-0F1D2C3B4A59\nGroupMembership: andrew\nNestedGroups: ABCDEF01-2345-6789-ABCD-EF0123456780\n",
      },
    })
    expect(failing(nested.lines)).toEqual(["only andrew may share the screen"])
  })

  // Intent: the approved plan (HOO-981, spec item 2): verify fails while any CI account, its home or a
  // start-up item that names it is still on the Mac.
  // Intent: the captain's words on HOO-984: verify should fail when the sign-in password file is absent,
  // since the setting alone leaves the Mac at the login window after a restart.
  it("fails when the stored automatic sign-in password is missing, though the setting names andrew", () => {
    const { lines } = verify({
      ...readings,
      autologin_password_file: { out: "" },
    })
    expect(failing(lines)).toEqual([
      "the stored automatic sign-in password is there, so the Mac signs andrew in by itself after a restart",
    ])
  })

  // Intent: the captain's choice on HOO-984 (write the sign-in file from the deploy): macOS reads the file only
  // when root owns it and nobody else can read it. Each case below breaks one part of that rule and nothing else.
  it("fails when the stored automatic sign-in password is readable by others", () => {
    const { lines } = verify({
      ...readings,
      autologin_password_file: { out: "root:wheel 644\n" },
    })
    expect(failing(lines)).toEqual([
      "the stored automatic sign-in password is there, so the Mac signs andrew in by itself after a restart",
    ])
  })

  it("fails when the stored automatic sign-in password is owned by someone other than root", () => {
    const { lines } = verify({
      ...readings,
      autologin_password_file: { out: "andrew:wheel 600\n" },
    })
    expect(failing(lines)).toEqual([
      "the stored automatic sign-in password is there, so the Mac signs andrew in by itself after a restart",
    ])
  })

  it("fails while a CI account is still on the Mac", () => {
    const { lines } = verify({ ...readings, ci_accounts: { out: "c4-ci\n" } })
    expect(failing(lines)).toEqual([
      "the CI accounts backroom-ci and c4-ci are gone, with their homes",
    ])
  })

  it("fails while a start-up item names a CI account", () => {
    const { lines } = verify({
      ...readings,
      ci_launch_items: {
        out: "/Library/LaunchDaemons/com.backroom-ci.runner.plist\n",
      },
    })
    expect(failing(lines)).toEqual([
      "no start-up item, automatic login or staging folder is left from the CI accounts",
    ])
  })

  // Intent: the approved plan (HOO-981, spec item 3): the Mac stays on the tailnet without a key
  // expiry, so an expiry date or a daemon that is not root's fails verify.
  it("fails when the tailnet device has a key expiry date", () => {
    const { lines } = verify({
      ...readings,
      tailscale_status: {
        out: JSON.stringify({
          BackendState: "Running",
          Version: "1.90.0-t0abc-g1",
          Self: {
            HostName: "mac-mini",
            DNSName: "mac-mini.tail1234.ts.net.",
            Tags: null,
            KeyExpiry: "2026-06-22T00:00:00Z",
          },
        }),
      },
    })
    expect(failing(lines)).toEqual([
      "the Mac is joined to the tailnet as mac-mini, untagged, with no key expiry",
    ])
  })

  // Intent: the approved plan (HOO-981, spec item 3): verify passes only when the Mac is joined under the
  // exact name mac-mini and Tailscale is current. A name the tailnet gave as mac-mini-1 is not that name.
  it("fails when the tailnet names the Mac something other than mac-mini", () => {
    const { lines } = verify({
      ...readings,
      tailscale_status: {
        out: JSON.stringify({
          BackendState: "Running",
          Version: "1.90.0-t0abc-g1",
          Self: {
            HostName: "mac-mini",
            DNSName: "mac-mini-1.tail1234.ts.net.",
            Tags: null,
            KeyExpiry: null,
          },
        }),
      },
    })
    expect(failing(lines)).toEqual([
      "the Mac is joined to the tailnet as mac-mini, untagged, with no key expiry",
    ])
  })

  // Intent: verify prints FAIL for an item it cannot read, rather than stopping with a template error.
  it("prints FAIL, not an error, when Tailscale's status cannot be read", () => {
    const { lines, status, output } = verify(
      {
        ...readings,
        tailscale_status: { out: "Tailscale is stopped.\n", rc: 1 },
      },
      undefined,
      { missing: [] },
      everyUnrealTool,
    )
    expect(status).not.toBe(0)
    expect(output).toContain(
      `2 of ${expectedItems.length} Mac mini checks failed`,
    )
    expect(output).not.toMatch(/TemplateError|Unexpected templating|Traceback/)
    expect(failing(lines)).toEqual([
      "Tailscale is current: Homebrew has no newer formula, and the daemon runs that version",
      "the Mac is joined to the tailnet as mac-mini, untagged, with no key expiry",
    ])
  })

  it("fails when Homebrew has a newer Tailscale formula", () => {
    const { lines } = verify({
      ...readings,
      tailscale_outdated: { out: "tailscale\n" },
    })
    expect(failing(lines)).toEqual([
      "Tailscale is current: Homebrew has no newer formula, and the daemon runs that version",
    ])
  })

  it("fails when tailscaled's plist is not owned by root", () => {
    const { lines } = verify({
      ...readings,
      tailscale_plist_owner: { out: "andrew\n" },
    })
    expect(failing(lines)).toEqual([
      "Tailscale is Homebrew's formula, started at boot by a root LaunchDaemon",
    ])
  })

  // Intent: an unfinished update cannot count as ready.
  it("fails while an install of this boot waits for its restart", () => {
    const boot =
      "{ sec = 1790000000, usec = 123456 } Mon Sep 21 10:13:20 2026\n"
    const { lines } = verify({
      ...readings,
      update_state: { out: `boot=${boot}rc=0\n` },
      macos_pending: {
        out: "Software Update Tool\n\nFinding available software\nNo new software available.\n",
      },
    })
    expect(failing(lines)).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
  })

  it("fails when the update state exists but cannot be read", () => {
    const { lines } = verify({ ...readings, update_state: { out: "", rc: 1 } })
    expect(failing(lines)).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
  })

  it("fails when the update list cannot be read, and when a macOS 27 update is pending", () => {
    expect(
      failing(verify({ ...readings, macos_pending: { out: "", rc: 1 } }).lines),
    ).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
    // A listing whose entry names no version is not read as "nothing pending".
    const unreadable =
      "Software Update found the following new or updated software:\n* Label: macOS Tahoe 27.4-27E100\n\tTitle: macOS\n"
    expect(
      failing(
        verify({ ...readings, macos_pending: { out: unreadable } }).lines,
      ),
    ).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
    const pending = [
      "Software Update Tool",
      "",
      "Software Update found the following new or updated software:",
      "* Label: macOS Tahoe 27.4-27E100",
      "\tTitle: macOS Tahoe 27.4, Version: 27.4, Size: 5000000KiB, Recommended: YES, Action: restart,",
      "",
    ].join("\n")
    expect(
      failing(verify({ ...readings, macos_pending: { out: pending } }).lines),
    ).toEqual([
      "macOS is 27, no 27 update is waiting and no install is waiting for its restart",
    ])
  })
})
