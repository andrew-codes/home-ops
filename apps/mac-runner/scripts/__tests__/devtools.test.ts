import { execFileSync, spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"

// Intent: devtools setup is repeatable and keeps the operator's edits (the approved setup must be
// safe to run again), and verify's devtools check passes only for a setup that finished at this
// revision. Real git, the real devtools tasks and the real applied check; only setup/macOS.sh is a stand-in.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "devtools-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0
const admin = userInfo().username
const uid = userInfo().uid

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      ...args,
    ],
    { encoding: "utf8" },
  )

const flake = (user: string, id: number) =>
  `{\n  user = "${user}";\n  uid = ${id};\n  other = 1;\n}\n`

const setup = (failFlag: string) => `#!/bin/bash
SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
echo "==> Step 3: personalize"
sed -i.bak -E 's/^([[:space:]]*user = ")[^"]+(";.*)/\\1${admin}\\2/; s/^([[:space:]]*uid = )[0-9]+(;.*)/\\1${uid}\\2/' "$SCRIPT_DIR/flake.nix" && rm -f "$SCRIPT_DIR/flake.nix.bak"
echo "==> Step 5: apps"
mas get 123
echo "==> Step 6: link"
[ -f ${JSON.stringify(failFlag)} ] && exit 1
ln -sfn "$SCRIPT_DIR" "$HOME/.dotfiles"
exit 0
`

type Outcome = {
  rc: number
  applied: number
  output: string
  stamp: string | undefined
}
type Setup = {
  home: string
  origin: string
  fail: string
  checkout: string
  run: () => Outcome
  check: () => Outcome
}

const withDevtools = (use: (s: Setup) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "devtools-test-"))
  try {
    const origin = path.join(root, "origin")
    mkdirSync(path.join(origin, "setup"), { recursive: true })
    const fail = path.join(root, "fail")
    git(origin, "init", "-q", "-b", "main")
    writeFileSync(path.join(origin, "flake.nix"), flake("upstream", 501))
    writeFileSync(path.join(origin, "setup", "macOS.sh"), setup(fail), {
      mode: 0o755,
    })
    git(origin, "add", "-A")
    git(origin, "commit", "-q", "-m", "first")

    const home = path.join(root, "home")
    mkdirSync(path.join(home, "developer", "repos"), { recursive: true })
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    // The async poll interval is a minute-scale wait the stand-in setup does not need.
    const tasks = path.join(copy, "tasks", "devtools.yml")
    writeFileSync(
      tasks,
      readFileSync(tasks, "utf8").replace("poll: 30", "poll: 1"),
    )
    const brew = path.join(root, "brew")
    const app = path.join(root, "Infinitary.app")
    writeFileSync(brew, "")
    mkdirSync(app)
    const vars = path.join(root, "vars.json")
    writeFileSync(
      vars,
      JSON.stringify({
        admin_username: admin,
        admin_home: home,
        devtools_url: origin,
        devtools_homebrew: brew,
        infinitary_app: app,
        devtools_timeout: 60,
      }),
    )
    const checkout = path.join(home, "developer", "repos", "devtools")
    const playbook = (tags: string[]) => {
      const result = spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          `@${vars}`,
          ...tags,
          path.join(copy, "play.yml"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            ANSIBLE_NOCOLOR: "1",
            ANSIBLE_ASYNC_DIR: path.join(root, "async"),
            ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
            ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
          },
        },
      )
      const output = `${result.stdout}${result.stderr}`
      const stampFile = path.join(
        home,
        ".local",
        "state",
        "mac-runner",
        "devtools-applied",
      )
      return {
        rc: result.status ?? -1,
        applied: Number(/applied-check-rc=(\d+)/.exec(output)?.[1] ?? -1),
        output,
        stamp: existsSync(stampFile)
          ? readFileSync(stampFile, "utf8").trim()
          : undefined,
      }
    }
    use({
      home,
      origin,
      fail,
      checkout,
      run: () => playbook([]),
      check: () => playbook(["--tags", "check"]),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(180_000)
const suite = hasAnsible ? describe : describe.skip
suite("devtools setup", () => {
  it("applies once, then leaves an unchanged checkout alone", () => {
    withDevtools(({ run, checkout, origin }) => {
      const first = run()
      const head = git(origin, "rev-parse", "HEAD").trim()
      expect({
        rc: first.rc,
        applied: first.applied,
        stamp: first.stamp,
      }).toEqual({ rc: 0, applied: 0, stamp: `${head} personal` })
      expect(git(checkout, "diff", "--stat").trim()).not.toBe("")
      const second = run()
      expect(second.output).toMatch(/changed=0/)
      expect({ rc: second.rc, applied: second.applied }).toEqual({
        rc: 0,
        applied: 0,
      })
    })
  })

  it("keeps an operator's staged edit of flake.nix and does not pull over it", () => {
    withDevtools(({ run, checkout, origin }) => {
      run()
      const flakePath = path.join(checkout, "flake.nix")
      writeFileSync(
        flakePath,
        readFileSync(flakePath, "utf8").replace("other = 1", "other = 2"),
      )
      git(checkout, "add", "flake.nix")
      writeFileSync(path.join(origin, "setup", "extra"), "x")
      git(origin, "add", "-A")
      git(origin, "commit", "-q", "-m", "second")
      const result = run()
      expect(result.output).toContain("has local changes")
      expect(git(checkout, "rev-parse", "HEAD").trim()).not.toBe(
        git(origin, "rev-parse", "HEAD").trim(),
      )
      expect(git(checkout, "diff", "--cached").trim()).toContain(
        "+  other = 2;",
      )
      expect(result.stamp).toMatch(/ personal local-changes$/)
    })
  })

  it("pulls a newer devtools over setup's own rewrite of flake.nix", () => {
    withDevtools(({ run, checkout, origin }) => {
      run()
      expect(readFileSync(path.join(checkout, "flake.nix"), "utf8")).toContain(
        `user = "${admin}";`,
      )
      writeFileSync(path.join(origin, "setup", "extra"), "x")
      git(origin, "add", "-A")
      git(origin, "commit", "-q", "-m", "second")
      const result = run()
      const head = git(origin, "rev-parse", "HEAD").trim()
      expect({
        localChanges: result.output.includes("has local changes"),
        head: git(checkout, "rev-parse", "HEAD").trim(),
        stamp: result.stamp,
      }).toEqual({ localChanges: false, head, stamp: `${head} personal` })
    })
  })

  // setup changes only the value on its two lines; an operator's change to those lines, a comment on
  // one or its removal included, is local work that a pull would throw away.
  it.each([
    [
      "removes the uid line",
      (text: string) => text.replace(/^[ \t]*uid = \d+;\n/m, ""),
    ],
    [
      "comments the user line",
      (text: string) =>
        text.replace(
          `user = "${admin}";`,
          `user = "${admin}"; # this Mac's admin`,
        ),
    ],
  ])(
    "keeps an operator's edit that %s and does not pull over it",
    (_edit, edit) => {
      withDevtools(({ run, checkout, origin }) => {
        run()
        const flakePath = path.join(checkout, "flake.nix")
        const edited = edit(readFileSync(flakePath, "utf8"))
        writeFileSync(flakePath, edited)
        writeFileSync(path.join(origin, "setup", "extra"), "x")
        git(origin, "add", "-A")
        git(origin, "commit", "-q", "-m", "second")
        const result = run()
        expect({
          localChanges: result.output.includes("has local changes"),
          pulled:
            git(checkout, "rev-parse", "HEAD").trim() ===
            git(origin, "rev-parse", "HEAD").trim(),
          kept: readFileSync(flakePath, "utf8") === edited,
        }).toEqual({ localChanges: true, pulled: false, kept: true })
      })
    },
  )

  // Intent: the captain's choice that deploy stops before setup would rewrite a local edit, and keeps it.
  it.each([
    [
      "the user line",
      (text: string) =>
        text.replace(`user = "${admin}";`, 'user = "someone-else";'),
      'user = "someone-else";',
      false,
    ],
    [
      "the uid line",
      (text: string) => text.replace(`uid = ${uid};`, "uid = 4242;"),
      "uid = 4242;",
      false,
    ],
    [
      "the user line, staged",
      (text: string) =>
        text.replace(`user = "${admin}";`, 'user = "someone-else";'),
      'user = "someone-else";',
      true,
    ],
  ])(
    "stops before setup rewrites an operator's edit of %s, and keeps it",
    (_line, edit, shown, staged) => {
      withDevtools(({ run, checkout }) => {
        run()
        const flakePath = path.join(checkout, "flake.nix")
        const edited = edit(readFileSync(flakePath, "utf8"))
        writeFileSync(flakePath, edited)
        if (staged) git(checkout, "add", "flake.nix")
        const result = run()
        expect({
          succeeded: result.rc === 0,
          stopped: result.output.includes(
            "Deploy stopped before setup and kept the edit",
          ),
          shown: result.output.includes(shown),
          kept: readFileSync(flakePath, "utf8") === edited,
        }).toEqual({ succeeded: false, stopped: true, shown: true, kept: true })
      })
    },
  )

  it("runs setup over an operator's edit that setup does not rewrite", () => {
    withDevtools(({ run, checkout }) => {
      run()
      const flakePath = path.join(checkout, "flake.nix")
      const edited = readFileSync(flakePath, "utf8").replace(
        "other = 1;",
        "other = 2;",
      )
      writeFileSync(flakePath, edited)
      const result = run()
      expect({
        rc: result.rc,
        applied: result.applied,
        kept: readFileSync(flakePath, "utf8") === edited,
      }).toEqual({ rc: 0, applied: 0, kept: true })
    })
  })

  it("keeps an index-only edit of flake.nix that the worktree undoes, and does not restore over it", () => {
    withDevtools(({ run, checkout, origin }) => {
      run()
      const flakePath = path.join(checkout, "flake.nix")
      const before = readFileSync(flakePath, "utf8")
      writeFileSync(flakePath, before.replace("other = 1", "other = 2"))
      git(checkout, "add", "flake.nix")
      writeFileSync(flakePath, before)
      writeFileSync(path.join(origin, "setup", "extra"), "x")
      git(origin, "add", "-A")
      git(origin, "commit", "-q", "-m", "second")
      const result = run()
      expect(result.output).toContain("has local changes")
      expect(git(checkout, "diff", "--cached").trim()).toContain(
        "+  other = 2;",
      )
    })
  })

  it("repairs a lost dotfiles link on a rerun at the same revision", () => {
    withDevtools(({ run, check, home }) => {
      run()
      rmSync(path.join(home, ".dotfiles"))
      expect(check().applied).toBe(1)
      const rerun = run()
      expect({ rc: rerun.rc, applied: rerun.applied }).toEqual({
        rc: 0,
        applied: 0,
      })
      expect(rerun.output).toMatch(
        /Install and configure devtools[\s\S]*changed: \[localhost\]/,
      )
    })
  })

  it("drops the earlier stamp when the new apply fails, so verify's check fails", () => {
    withDevtools(({ run, check, checkout, fail }) => {
      expect(run().applied).toBe(0)
      writeFileSync(path.join(checkout, "notes.txt"), "mine")
      writeFileSync(fail, "")
      const failed = run()
      expect(failed.rc).not.toBe(0)
      expect({ stamp: failed.stamp, applied: check().applied }).toEqual({
        stamp: undefined,
        applied: 1,
      })
    })
  })

  it("fails the applied check for a stamp of another revision and passes the real one", () => {
    withDevtools(({ run, check, home, origin }) => {
      run()
      const stampFile = path.join(
        home,
        ".local",
        "state",
        "mac-runner",
        "devtools-applied",
      )
      const real = readFileSync(stampFile, "utf8")
      writeFileSync(stampFile, "0000 personal\n")
      expect(check().applied).toBe(1)
      writeFileSync(stampFile, real)
      expect(check().applied).toBe(0)
      expect(real.trim()).toBe(
        `${git(origin, "rev-parse", "HEAD").trim()} personal`,
      )
    })
  })
})
