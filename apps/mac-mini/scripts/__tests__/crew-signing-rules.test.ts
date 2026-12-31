import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const installer = path.join(
  __dirname,
  "../../src/deployment/files/crew-signing.py",
)

const SEED = 0x1493
const CASES = 40

// mulberry32: the same seed gives the same cases on every computer.
const generator = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Every file under `folder`, with its bytes and mode. */
const files = (folder: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .map((name) => path.join(folder, name))
      .filter((file) => statSync(file).isFile())
      .map((file) => [
        path.relative(folder, file),
        // The inode shows a file that was replaced with the same bytes.
        `${statSync(file).mode & 0o777} ${statSync(file).ino} ${readFileSync(file, "base64")}`,
      ]),
  )

// Intent: the task's goal for the Mac mini's signer. "A deploy must restore that same key and never make
// another, and must change nothing when the key is already in place", and the personal signer stays as it was.
it("restores the vault's key, changes nothing once it is in place, and leaves the personal signer alone", () => {
  const root = mkdtempSync(path.join(tmpdir(), "crew-signing-rules-"))
  const locked = path.join(root, "locked")
  try {
    const random = generator(SEED)
    const chance = () => random() < 0.5
    const pick = <T>(from: ReadonlyArray<T>): T =>
      from[Math.floor(random() * from.length)]
    const keys = ["mac-mini-crew-signing", "crew key {{ 1 }}", ""].map(
      (comment, index) => {
        const file = path.join(root, `key-${index}`)
        expect(
          spawnSync("ssh-keygen", [
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            comment,
            "-f",
            file,
          ]).status,
        ).toBe(0)
        return file
      },
    )
    // Stands for a personal folder that the deploy's user may not look into.
    mkdirSync(locked, { mode: 0o000 })
    for (let index = 0; index < CASES; index++) {
      const home = path.join(root, `home-${index}`)
      mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
      const env = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
      }
      const git = (...args: string[]) =>
        spawnSync("git", args, { encoding: "utf8", env }).stdout
      writeFileSync(
        path.join(home, ".gitconfig"),
        "[include]\n\tpath = ~/.gitconfig.local\n",
      )
      const local = path.join(home, ".gitconfig.local")
      const personal = [
        `[user]\n\tsigningKey = personal-${index}\n`,
        "[commit]\n\tgpgSign = false\n",
        "[gpg]\n\tformat = openpgp\n",
        `[gpg "ssh"]\n\tallowedSignersFile = signers-${index}\n`,
        "[alias]\n\tst = status\n",
        "[core]\n\teditor = vi",
      ].filter(chance)
      if (chance()) writeFileSync(local, personal.join(""))
      const repository = path.join(home, "personal")
      git("init", "-q", repository)
      const settings = () =>
        git(
          "-C",
          repository,
          "config",
          "--get-regexp",
          "^(user\\.signingkey|commit\\.gpgsign|gpg\\.)",
        )
      const before = settings()

      // What the Mac holds already: nothing, the vault's key, or another one, with any mode.
      const vault = pick(keys)
      const installed = path.join(home, ".ssh/infinitary_crew_signing_ed25519")
      const held = pick(["nothing", "same", "other"])
      if (held !== "nothing") {
        copyFileSync(
          held === "same" ? vault : pick(keys.filter((key) => key !== vault)),
          installed,
        )
        chmodSync(installed, pick([0o600, 0o644]))
      }
      // The field as 1Password may give it back: with or without its last line break, or with more of them.
      const stored =
        readFileSync(vault, "utf8").trim() + pick(["", "\n", "\n\n"])
      const deploy = () => {
        const run = spawnSync("python3", [installer, home], {
          input: stored,
          encoding: "utf8",
          env,
        })
        expect({ index, status: run.status, stderr: run.stderr }).toEqual({
          index,
          status: 0,
          stderr: "",
        })
        return run.stdout.trim()
      }

      deploy()
      // Compared as a boolean, so that a failure prints no key bytes.
      expect({
        index,
        installed: readFileSync(installed).equals(readFileSync(vault)),
      }).toEqual({ index, installed: true })
      expect(statSync(installed).mode & 0o777).toBe(0o600)
      expect(
        readdirSync(path.join(home, ".ssh"))
          .filter((name) => name.includes("signing"))
          .sort(),
      ).toEqual([
        "infinitary_crew_signing_ed25519",
        "infinitary_crew_signing_ed25519.pub",
      ])
      expect({ index, settings: settings() }).toEqual({
        index,
        settings: before,
      })

      // Lines that someone, or `git config`, adds after the crew block and that do not touch signing.
      const added = [
        () => appendFileSync(local, "[pull]\n\trebase = true\n"),
        () => appendFileSync(local, "# a note\n"),
        () => git("config", "--file", local, "init.defaultBranch", "main"),
        () =>
          git("config", "--file", local, "user.signingkey", `later-${index}`),
        // Sections that hold signing settings elsewhere, with settings that are not signing ones.
        () => appendFileSync(local, "[user]\n\temail = later@example.test\n"),
        () => appendFileSync(local, "[commit]\n\tverbose = true\n"),
        // Signing settings that already hold.
        () => appendFileSync(local, "[commit]\n\tgpgSign = yes\n"),
        () => appendFileSync(local, "[gpg]\n\tformat = ssh\n"),
        // Signing settings that an include changes and a later line, or a later include, takes back.
        () => {
          writeFileSync(path.join(home, "off"), "[commit]\n\tgpgSign = false\n")
          appendFileSync(
            local,
            "[include]\n\tpath = off\n[commit]\n\tgpgSign = true\n",
          )
        },
        () => {
          writeFileSync(path.join(home, "ssh"), "[gpg]\n\tformat = ssh\n")
          appendFileSync(
            local,
            "[gpg]\n\tformat = openpgp\n[include]\n\tpath = ssh\n",
          )
        },
        // One condition holds for both of its files or neither, side by side or in separate sections.
        () => {
          writeFileSync(path.join(home, "off"), "[commit]\n\tgpgSign = false\n")
          writeFileSync(path.join(home, "on"), "[commit]\n\tgpgSign = true\n")
          appendFileSync(
            local,
            '[includeIf "onbranch:side"]\n\tpath = off\n\tpath = on\n',
          )
        },
        () => {
          writeFileSync(
            path.join(home, "openpgp"),
            "[gpg]\n\tformat = openpgp\n",
          )
          writeFileSync(path.join(home, "ssh"), "[gpg]\n\tformat = ssh\n")
          appendFileSync(
            local,
            '[includeIf "onbranch:apart"]\n\tpath = openpgp\n[core]\n\teditor = vi\n[includeIf "onbranch:apart"]\n\tpath = ssh\n',
          )
        },
        // More conditions than the check reads combinations of, none of which can change the signer.
        () => {
          writeFileSync(path.join(home, "quiet"), "[alias]\n\tci = commit\n")
          writeFileSync(
            path.join(home, "restated"),
            "[commit]\n\tgpgSign = true\n[include]\n\tpath = quiet\n",
          )
          for (let branch = 0; branch < 21; branch++) {
            appendFileSync(
              local,
              `[includeIf "onbranch:quiet-${branch}"]\n\tpath = ${["quiet", "absent", "restated"][branch % 3]}\n`,
            )
          }
        },
        // A personal checkout's include that only that checkout can read.
        () =>
          appendFileSync(
            local,
            `[includeIf "worktree:~/private/"]\n\tpath = ${path.join(locked, "signer")}\n`,
          ),
        // Settings of the other signature format, which the crew signer does not use.
        () => appendFileSync(local, '[gpg "openpgp"]\n\tprogram = gpg2\n'),
        // An include that brings no signing setting, and one with a signer for personal checkouts only.
        () => {
          writeFileSync(
            path.join(home, "aliases"),
            "[alias]\n\tco = checkout\n",
          )
          appendFileSync(local, "[include]\n\tpath = aliases\n")
        },
        () => {
          writeFileSync(
            path.join(home, "work-signer"),
            "[user]\n\tsigningKey = work\n",
          )
          appendFileSync(
            local,
            '[includeIf "worktree:~/work/"]\n\tpath = work-signer\n',
          )
        },
      ].filter(chance)
      added.forEach((add) => add())
      const changedSettings = settings()
      const held_files = files(home)
      expect({ index, said: deploy() }).toEqual({ index, said: "UNCHANGED" })
      const after = files(home)
      expect({
        index,
        changed: Object.keys({ ...held_files, ...after }).filter(
          (name) => held_files[name] !== after[name],
        ),
      }).toEqual({ index, changed: [] })
      expect(settings()).toBe(changedSettings)
      expect(existsSync(`${local}.lock`)).toBe(false)

      // A signing section added below the block would override it, so the next deploy puts the block
      // after it again.
      writeFileSync(
        path.join(home, "unsigned"),
        "[commit]\n\tgpgSign = false\n",
      )
      writeFileSync(path.join(home, "signed"), "[commit]\n\tgpgSign = true\n")
      writeFileSync(path.join(home, "outer"), "[include]\n\tpath = unsigned\n")
      appendFileSync(
        local,
        pick([
          "[commit]\n\tgpgSign = false\n",
          "[Commit]\n\tgpgSign = false\n",
          "[COMMIT]\n\tgpgSign = false\n",
          "[include]\n\tpath = unsigned\n",
          "[include]\n\tpath = ~/unsigned\n",
          // A condition that does not hold takes nothing back.
          '[commit]\n\tgpgSign = false\n[includeIf "onbranch:other"]\n\tpath = signed\n',
          // An override one include deeper.
          '[includeIf "onbranch:main"]\n\tpath = outer\n',
          // One condition can hold without the other.
          '[includeIf "onbranch:off"]\n\tpath = unsigned\n[includeIf "onbranch:on"]\n\tpath = signed\n',
          // Conditions that a checkout inside Infinitary can meet.
          '[includeIf "gitdir:~/personal/"]\n\tpath = unsigned\n',
          '[includeIf "onbranch:main"]\n\tpath = unsigned\n',
          '[includeIf "worktree:~/.config/infinitary/worktrees/"]\n\tpath = unsigned\n',
        ]),
      )
      expect({ index, said: deploy() }).toEqual({ index, said: "SETTINGS" })
      const crew = path.join(home, ".config/infinitary/work")
      git("init", "-q", crew)
      expect(git("-C", crew, "config", "--get", "commit.gpgsign")).toBe(
        "true\n",
      )
    }
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)
