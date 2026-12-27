import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

// Intent: "The setup writes it, and the deploy keeps it" (the approved plan's one
// sudoers file): removing the deploy's file must end passwordless sudo, and verify checks that
// without removing any rule on the Mac. The script judges a disposable copy of the policy without
// that file; here it runs, with the real visudo, on policies built from macOS's own /etc/sudoers.
const script = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "deployment",
  "files",
  "sudo-policy-without.sh",
)
// The script reads macOS's visudo, which names each file of the policy it parses. Other visudo
// programs differ: Ubuntu 26.04's visudo-rs names only the main file and refuses an include outside
// /etc. So the suite runs on a Mac only.
const onMac = process.platform === "darwin"

// macOS 27's /etc/sudoers, its comments shortened; the drop-in folder is the test's own.
const macosSudoers = (dropIns: string) =>
  [
    "# Sample /etc/sudoers file.",
    "Defaults\tenv_reset",
    'Defaults\tenv_keep += "BLOCKSIZE"',
    'Defaults\tenv_keep += "COLORFGBG COLORTERM"',
    'Defaults\tenv_keep += "__CF_USER_TEXT_ENCODING"',
    'Defaults\tenv_keep += "CHARSET LANG LANGUAGE LC_ALL LC_COLLATE LC_CTYPE"',
    'Defaults\tenv_keep += "LC_MESSAGES LC_MONETARY LC_NUMERIC LC_TIME"',
    'Defaults\tenv_keep += "LINES COLUMNS"',
    'Defaults\tenv_keep += "LSCOLORS"',
    'Defaults\tenv_keep += "SSH_AUTH_SOCK"',
    'Defaults\tenv_keep += "TZ"',
    'Defaults\tenv_keep += "DISPLAY XAUTHORIZATION XAUTHORITY"',
    'Defaults\tenv_keep += "EDITOR VISUAL"',
    'Defaults\tenv_keep += "HOME MAIL"',
    'Defaults\tlecture_file = "/etc/sudo_lecture"',
    "# User_Alias\tFULLTIMERS = millert, mikef, dowdy",
    "# root and users in group wheel can run anything on any machine as any user",
    "root\t\tALL = (ALL) ALL",
    "%admin\t\tALL = (ALL) ALL",
    "## Read drop-in files from /private/etc/sudoers.d",
    "## (the '#' here does not indicate a comment)",
    `#includedir ${dropIns}`,
    "",
  ].join("\n")
// What devtools' nix-darwin adds (the env_keep entries the Mac's `sudo -l` shows after macOS's own).
const nixDarwin =
  'Defaults env_keep += "TERMINFO_DIRS"\nDefaults env_keep += "TERMINFO"\n'
const deployRule = "andrew ALL=(ALL) NOPASSWD:ALL\n"

type Policy = {
  // The main file, given the folder the policy is built in.
  sudoers?: (root: string) => string
  // Drop-in files by name, beside nix-darwin's and the deploy's.
  files?: Record<string, string>
  // Links in the policy's folder, by name, to a folder of it.
  links?: Record<string, string>
  // nix-darwin's file laid out as nix-darwin writes it on the Mac: the drop-in is a link to
  // static/sudoers.d/<name>, static is a link to a folder in the store, and that entry is a
  // link to the file itself, also in the store.
  nixDarwinInStore?: boolean
  // Files in a folder of the policy's own that is not the drop-in folder, by name.
  elsewhere?: Record<string, string>
  // A drop-in removed from the live policy after the script has copied and judged it, as when
  // nix-darwin's activation rewrites the folder while verify runs.
  removedAfterCopy?: string
  // A drop-in whose copy goes missing at the same moment, before the scan reads it.
  removedFromCopy?: string
}

const judge = ({
  sudoers = (root) => macosSudoers(path.join(root, "sudoers.d")),
  files = {},
  links = {},
  nixDarwinInStore = false,
  elsewhere = {},
  removedAfterCopy,
  removedFromCopy,
}: Policy) => {
  const root = realpathSync(mkdtempSync("/tmp/sudo-policy-test-"))
  try {
    mkdirSync(path.join(root, "sudoers.d"))
    const main = path.join(root, "sudoers")
    const mainText = sudoers(root)
    writeFileSync(main, mainText)
    const dropIns = Object.entries({
      "10-nix-darwin-extra-config": nixDarwin,
      "90-mac-mini-admin": deployRule,
      ...files,
    }).map(([name, text]) => {
      const file = path.join(root, "sudoers.d", name)
      if (nixDarwinInStore && name === "10-nix-darwin-extra-config") {
        const stored = path.join(root, "store", `87bgpz51-etc-${name}`)
        const staticDir = path.join(root, "store", "ddicl4hi-etc", "etc")
        mkdirSync(path.join(staticDir, "sudoers.d"), { recursive: true })
        writeFileSync(stored, text)
        symlinkSync(stored, path.join(staticDir, "sudoers.d", name))
        symlinkSync(staticDir, path.join(root, "static"))
        symlinkSync(path.join(root, "static", "sudoers.d", name), file)
        return stored
      }
      writeFileSync(file, text)
      return file
    })
    for (const [name, text] of Object.entries(elsewhere)) {
      mkdirSync(path.join(root, "elsewhere"), { recursive: true })
      writeFileSync(path.join(root, "elsewhere", name), text)
    }
    for (const [name, target] of Object.entries(links))
      symlinkSync(path.join(root, target), path.join(root, name))
    const digest = () =>
      createHash("sha256")
        .update(
          [main, ...dropIns]
            .filter((file) => path.basename(file) !== removedAfterCopy)
            .map((file) => `${file}\n${readFileSync(file, "utf8")}`)
            .join("\n"),
        )
        .digest("hex")
    const before = digest()
    // The script's first sort starts once the copy is made, beside visudo's check of the copy and
    // before the scan, so the files go then.
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    // /tmp also holds the copies of a test run beside this one, so mktemp records the one it makes.
    const copy = path.join(root, "copy")
    writeFileSync(
      path.join(bin, "mktemp"),
      `#!/bin/sh\nmade=$(/usr/bin/mktemp "$@") || exit\necho "$made" | tee '${copy}'\n`,
      { mode: 0o755 },
    )
    // The copy lives under the script's own /tmp/mac-mini-sudoers.* folder, at the live path.
    const removed = [
      ...(removedAfterCopy === undefined
        ? []
        : [`'${path.join(root, "sudoers.d", removedAfterCopy)}'`]),
      ...(removedFromCopy === undefined
        ? []
        : [
            `/tmp/mac-mini-sudoers.*/root'${path.join(root, "sudoers.d", removedFromCopy)}'`,
          ]),
    ]
    if (removed.length > 0)
      writeFileSync(
        path.join(bin, "sort"),
        `#!/bin/sh\nrm -f ${removed.join(" ")}\nexec /usr/bin/sort "$@"\n`,
        { mode: 0o755 },
      )
    const run = spawnSync(
      "/bin/sh",
      [script, path.join(root, "sudoers.d", "90-mac-mini-admin"), main],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    )
    return {
      rc: run.status,
      lines: run.stdout.split("\n").filter(Boolean),
      root,
      lineOf: (text: string) => mainText.split("\n").indexOf(text) + 1,
      policyUnchanged: digest() === before,
      copyRemoved: !existsSync(readFileSync(copy, "utf8").trim()),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const suite = onMac ? describe : describe.skip
suite("the sudo policy without the deploy's file", () => {
  it("passes macOS's own policy with nix-darwin's file, and leaves the policy as it was", () => {
    const result = judge({})
    expect({
      rc: result.rc,
      lines: result.lines,
      policyUnchanged: result.policyUnchanged,
      copyRemoved: result.copyRemoved,
    }).toEqual({
      rc: 0,
      lines: ["deploy-file-read=yes", "remaining-parses=yes"],
      policyUnchanged: true,
      copyRemoved: true,
    })
  })

  // Intent: the live proof on the Mac mini, where verify's sudoers row failed with
  // remaining-parses=no: nix-darwin's drop-in is a link into the Nix store, and a copy kept at the
  // link's end sat outside the folder the copied policy includes, so the copy never read it.
  it("passes nix-darwin's file reached through its links into the store, as on the Mac", () => {
    const result = judge({ nixDarwinInStore: true })
    expect({
      rc: result.rc,
      lines: result.lines,
      policyUnchanged: result.policyUnchanged,
      copyRemoved: result.copyRemoved,
    }).toEqual({
      rc: 0,
      lines: ["deploy-file-read=yes", "remaining-parses=yes"],
      policyUnchanged: true,
      copyRemoved: true,
    })
  })

  // Intent: the same scenario's adverse case: a rule in a file the policy reaches through a link
  // still makes the row fail, named by the drop-in sudo reads it as.
  it("names authentication switched off in nix-darwin's file reached through its links", () => {
    const result = judge({
      nixDarwinInStore: true,
      files: {
        "10-nix-darwin-extra-config": `${nixDarwin}Defaults:andrew !authenticate\n`,
      },
    })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=yes",
      `skip=${result.root}/sudoers.d/10-nix-darwin-extra-config:3`,
    ])
  })

  // Intent: the same fix: an include of one file through a link keeps that file in the copy, named
  // by the link the policy includes it by.
  it("names a rule in a file included through a link", () => {
    const result = judge({
      sudoers: (root) =>
        `${macosSudoers(path.join(root, "sudoers.d"))}#include ${path.join(root, "extra")}\n`,
      elsewhere: { "91-extra": deployRule },
      links: { extra: "elsewhere/91-extra" },
    })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=yes",
      `skip=${result.root}/extra:1`,
    ])
  })

  it("names the same rule in another file", () => {
    const result = judge({ files: { "91-extra": deployRule } })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=yes",
      `skip=${result.root}/sudoers.d/91-extra:1`,
    ])
  })

  // Intent: the review finding that the scan must judge the copy visudo validated: a file that
  // leaves the live policy after the copy was judged is still scanned in the copy, and the file
  // after it in the policy does not hide what it held.
  it("scans the copy it judged, not the live files, which may have changed since", () => {
    const result = judge({
      files: { "05-extra": deployRule },
      removedAfterCopy: "05-extra",
    })
    expect({ rc: result.rc, lines: result.lines }).toEqual({
      rc: 0,
      lines: [
        "deploy-file-read=yes",
        "remaining-parses=yes",
        `skip=${result.root}/sudoers.d/05-extra:1`,
      ],
    })
  })

  // Intent: the same finding: a copy the scan cannot read stops the script, even when the file
  // after it in the policy scans.
  it("fails when a copy it judged cannot be read for the scan", () => {
    const result = judge({
      files: { "05-extra": deployRule },
      removedFromCopy: "05-extra",
    })
    expect(result.rc).not.toBe(0)
    expect(result.lines).not.toContain(
      `skip=${result.root}/sudoers.d/05-extra:1`,
    )
  })

  it("names an exempt group in /etc/sudoers and authentication switched off in nix-darwin's file", () => {
    const exempt = "Defaults\texempt_group = admin"
    const result = judge({
      sudoers: (root) =>
        macosSudoers(path.join(root, "sudoers.d")).replace(
          "Defaults\tenv_reset\n",
          `Defaults\tenv_reset\n${exempt}\n`,
        ),
      files: {
        "10-nix-darwin-extra-config": `${nixDarwin}Defaults:andrew !authenticate\n`,
      },
    })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=yes",
      `skip=${result.root}/sudoers:${result.lineOf(exempt)}`,
      `skip=${result.root}/sudoers.d/10-nix-darwin-extra-config:3`,
    ])
  })

  it("says so when sudo does not read the deploy's file", () => {
    const result = judge({
      sudoers: () => "root ALL = (ALL) ALL\n%admin ALL = (ALL) ALL\n",
    })
    expect(result.lines).toEqual([
      "deploy-file-read=no",
      "remaining-parses=yes",
    ])
  })

  // The copy follows the link to the real folder, so it still holds nix-darwin's file and reads
  // nothing of the live folder.
  it("follows an include through a link to the drop-in folder", () => {
    const result = judge({
      sudoers: (root) => macosSudoers(path.join(root, "drop-ins")),
      links: { "drop-ins": "sudoers.d" },
    })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=yes",
    ])
  })

  // An include the copy cannot rewrite (here one followed by a comment, which sudo allows) leaves the
  // copy short of nix-darwin's file, and the copy says it does not match rather than judge less.
  it("says the copy does not reproduce the policy when it cannot follow an include", () => {
    const result = judge({
      sudoers: (root) =>
        macosSudoers(`${path.join(root, "sudoers.d")} # drop-ins`),
    })
    expect(result.lines).toEqual([
      "deploy-file-read=yes",
      "remaining-parses=no",
    ])
  })
})
