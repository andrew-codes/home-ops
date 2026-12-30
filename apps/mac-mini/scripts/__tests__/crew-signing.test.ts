import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { machine, tmpdir } from "node:os"
import path from "node:path"

const script = path.join(
  __dirname,
  "../../src/deployment/files/crew-signing.py",
)
const verify = path.join(
  __dirname,
  "../../src/deployment/files/crew-signing-verify.py",
)

// Intent: the Mac mini crew signing goal scopes its own key to Infinitary and leaves personal signing alone.
it("signs in both Infinitary folders while personal repositories keep their signer", () => {
  const root = mkdtempSync(path.join(tmpdir(), "crew-signing-"))
  try {
    const home = path.join(root, "home")
    mkdirSync(home)
    const env = {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    }
    const run = (program: string, args: string[], input?: string) => {
      const result = spawnSync(program, args, { encoding: "utf8", env, input })
      expect(result.status).toBe(0)
      if (input)
        expect((result.stdout + result.stderr).includes(input)).toBe(false)
      return result.stdout
    }
    const key = path.join(root, "key")
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
    const privateKey = readFileSync(key, "utf8")
    const personalKey = path.join(root, "personal-ed25519")
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", personalKey])
    const nextPersonalKey = path.join(root, "next-personal-ed25519")
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", nextPersonalKey])
    const personalSigners = path.join(root, "personal-signers")
    writeFileSync(
      personalSigners,
      `* namespaces="git" ${readFileSync(`${personalKey}.pub`, "utf8")}* namespaces="git" ${readFileSync(`${nextPersonalKey}.pub`, "utf8")}`,
    )
    writeFileSync(
      path.join(home, ".gitconfig"),
      "[commit]\n gpgsign = false\n[gpg]\n format = openpgp\n[user]\n name = Test\n email = test@example.test\n[include]\n path = ~/.gitconfig.local\n",
    )
    writeFileSync(
      path.join(home, ".gitconfig.local"),
      `[user]\n signingkey = ${JSON.stringify(`${personalKey}.old`)}\n[gpg "ssh"]\n allowedSignersFile = ${JSON.stringify(personalSigners)}\n`,
    )
    const personalRepo = path.join(home, "personal")
    mkdirSync(personalRepo)
    run("git", ["-C", personalRepo, "init", "-q"])
    run("git", [
      "config",
      "--file",
      path.join(home, ".gitconfig.local"),
      "user.signingkey",
      personalKey,
    ])
    const personalSettings = [
      "user.signingkey",
      "commit.gpgsign",
      "gpg.format",
    ].map((name) =>
      run("git", ["-C", personalRepo, "config", "--get", name]).trim(),
    )
    run("git", [
      "-C",
      personalRepo,
      "-c",
      "commit.gpgsign=true",
      "-c",
      "gpg.format=ssh",
      "commit",
      "--allow-empty",
      "-qm",
      "before",
    ])
    run("git", [
      "-C",
      personalRepo,
      "-c",
      "gpg.format=ssh",
      "verify-commit",
      "HEAD",
    ])
    const lock = path.join(home, ".gitconfig.local.lock")
    writeFileSync(lock, "another Git config writer")
    const concurrentGit = spawnSync(
      "git",
      [
        "config",
        "--file",
        path.join(home, ".gitconfig.local"),
        "user.signingkey",
        "conflicting-key",
      ],
      { encoding: "utf8", env },
    )
    expect(concurrentGit.status).not.toBe(0)
    const locked = spawnSync("python3", [script, home], {
      input: privateKey,
      encoding: "utf8",
      env,
    })
    expect(locked.status).not.toBe(0)
    expect(readFileSync(lock, "utf8")).toBe("another Git config writer")
    expect(
      ["user.signingkey", "commit.gpgsign", "gpg.format"].map((name) =>
        run("git", ["-C", personalRepo, "config", "--get", name]).trim(),
      ),
    ).toEqual(personalSettings)
    rmSync(lock)
    const pending = path.join(
      home,
      ".ssh/.infinitary_crew_signing_ed25519.pending",
    )
    writeFileSync(pending, "interrupted staging", { mode: 0o600 })
    expect(run("python3", [script, home], privateKey).trim()).toBe("CHANGED")
    expect(existsSync(pending)).toBe(false)
    expect(
      ["user.signingkey", "commit.gpgsign", "gpg.format"].map((name) =>
        run("git", ["-C", personalRepo, "config", "--get", name]).trim(),
      ),
    ).toEqual(personalSettings)
    expect(run("python3", [script, home], privateKey).trim()).toBe("UNCHANGED")
    expect(
      statSync(path.join(home, ".ssh/infinitary_crew_signing_ed25519")).mode &
        0o777,
    ).toBe(0o600)
    run("git", [
      "config",
      "--file",
      path.join(home, ".gitconfig.local"),
      "user.signingkey",
      nextPersonalKey,
    ])
    for (const [name, value] of [
      ["commit.gpgsign", "false"],
      ["gpg.format", "openpgp"],
    ]) {
      run("git", [
        "config",
        "--file",
        path.join(home, ".gitconfig.local"),
        name,
        value,
      ])
    }
    run("git", [
      "-C",
      personalRepo,
      "-c",
      "commit.gpgsign=true",
      "-c",
      "gpg.format=ssh",
      "commit",
      "--allow-empty",
      "-qm",
      "after",
    ])
    run("git", [
      "-C",
      personalRepo,
      "-c",
      "gpg.format=ssh",
      "verify-commit",
      "HEAD",
    ])
    for (const relative of [
      "Library/Application Support/infinitary/work/repo",
      ".config/infinitary/work/repo",
    ]) {
      const repo = path.join(home, relative)
      mkdirSync(repo, { recursive: true })
      run("git", ["-C", repo, "init", "-q"])
      run("git", ["-C", repo, "commit", "--allow-empty", "-qm", "test"])
      run("git", ["-C", repo, "verify-commit", "HEAD"])
      const worktree = `${repo}-worktree`
      run("git", [
        "-C",
        repo,
        "worktree",
        "add",
        "-q",
        "-b",
        "crew-worktree",
        worktree,
      ])
      run("git", ["-C", worktree, "commit", "--allow-empty", "-qm", "worktree"])
      run("git", ["-C", worktree, "verify-commit", "HEAD"])
    }
    for (const relative of [
      "Library/Application Support/infinitary-other/repo",
      ".config/infinitary-other/repo",
    ]) {
      const personal = path.join(home, relative)
      mkdirSync(personal, { recursive: true })
      run("git", ["-C", personal, "init", "-q"])
      expect(
        run("git", [
          "-C",
          personal,
          "config",
          "--get",
          "user.signingkey",
        ]).trim(),
      ).toBe(nextPersonalKey)
    }
    // The captain's choice on review: the checkout's folder decides, wherever its main repository is.
    const crewMain = path.join(home, ".config/infinitary/work/repo")
    const personalMain = path.join(home, "personal")
    for (const [main, checkout, signer] of [
      [crewMain, path.join(home, "outside-checkout"), nextPersonalKey],
      [
        personalMain,
        path.join(home, ".config/infinitary/work/inside-checkout"),
        path.join(realpathSync(home), ".ssh/infinitary_crew_signing_ed25519"),
      ],
    ]) {
      run("git", ["-C", main, "worktree", "add", "-q", "--detach", checkout])
      expect(
        run("git", [
          "-C",
          checkout,
          "config",
          "--get",
          "user.signingkey",
        ]).trim(),
      ).toBe(signer)
    }
    // A linked checkout inside Infinitary keeps its .git directory with its personal main repository, so a later
    // include for that directory would sign it with the personal key.
    const linked = path.join(home, ".config/infinitary/work/inside-checkout")
    const personalInclude = path.join(home, "personal-repository-signer")
    writeFileSync(
      personalInclude,
      `[user]\n\tsigningKey = ${JSON.stringify(personalKey)}\n`,
    )
    appendFileSync(
      path.join(home, ".gitconfig.local"),
      '[includeIf "gitdir:~/personal/"]\n\tpath = personal-repository-signer\n',
    )
    expect(run("python3", [script, home], privateKey).trim()).toBe("SETTINGS")
    const signerIn = (repository: string) =>
      run("git", [
        "-C",
        repository,
        "config",
        "--get",
        "user.signingkey",
      ]).trim()
    expect(signerIn(linked)).toBe(
      path.join(realpathSync(home), ".ssh/infinitary_crew_signing_ed25519"),
    )
    expect(signerIn(personalMain)).toBe(personalKey)
    expect(run("python3", [script, home], privateKey).trim()).toBe("UNCHANGED")
    writeFileSync(
      personalInclude,
      `[user]\n\tsigningKey = ${JSON.stringify(nextPersonalKey)}\n`,
    )
    // Seeded path variants check that sibling names do not inherit the crew signer.
    let seed = 0x5eed
    for (let i = 0; i < 24; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const inside = i % 2 === 0
      const base = inside
        ? "Library/Application Support/infinitary"
        : "Library/Application Support/infinitary-other"
      const repo = path.join(
        home,
        base,
        `project ${seed.toString(16)}`,
        `worktree-${i}`,
      )
      mkdirSync(repo, { recursive: true })
      run("git", ["-C", repo, "init", "-q"])
      expect(
        run("git", ["-C", repo, "config", "--get", "user.signingkey"]).trim(),
      ).toBe(
        inside
          ? path.join(
              realpathSync(home),
              ".ssh/infinitary_crew_signing_ed25519",
            )
          : nextPersonalKey,
      )
    }
    expect(run("python3", [verify, home]).trim()).toBe(
      "PASS: Infinitary crew signing",
    )
    const published = path.join(
      home,
      ".ssh/infinitary_crew_signing_ed25519.pub",
    )
    const originalPublic = readFileSync(published, "utf8")
    writeFileSync(published, readFileSync(`${personalKey}.pub`, "utf8"))
    const wrongPublic = spawnSync("python3", [verify, home], {
      encoding: "utf8",
      env,
    })
    expect(wrongPublic.status).not.toBe(0)
    expect(wrongPublic.stderr).toContain(
      "The public key does not match the signing key",
    )
    writeFileSync(published, originalPublic)
    const realGit = spawnSync("which", ["git"], {
      encoding: "utf8",
      env,
    }).stdout.trim()
    const bin = path.join(root, "bin")
    mkdirSync(bin)
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$2:$3" in */worktree:verify-commit) touch ${JSON.stringify(path.join(root, "worktree-verify-attempted"))}; exit 91 ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    )
    const brokenWorktree = spawnSync("python3", [verify, home], {
      encoding: "utf8",
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
    })
    expect(brokenWorktree.status).not.toBe(0)
    expect(existsSync(path.join(root, "worktree-verify-attempted"))).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Intent: the captain's choice on review may need a newer Git, and an older one skips the condition without a word,
// so the installer must stop before it writes.
it("writes nothing when Git cannot scope the signer by checkout folder", () => {
  const root = mkdtempSync(path.join(tmpdir(), "crew-signing-old-git-"))
  try {
    const home = path.join(root, "home")
    const bin = path.join(root, "bin")
    mkdirSync(home)
    mkdirSync(bin)
    const realGit = spawnSync("which", ["git"], {
      encoding: "utf8",
    }).stdout.trim()
    // Git 2.43 reads no value through the condition it does not know: exit 1 and no output.
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$*" in\n--version) echo "git version 2.43.0"; exit ;;\n--exec-path) echo /usr/lib/git-core; exit ;;\n*crew.probe) exit 1 ;;\nesac\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    )
    const result = spawnSync("python3", [script, home], {
      input: "a key that is never read",
      encoding: "utf8",
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    })
    expect(result.stdout.trim().split("\n")).toEqual([
      "NO SCOPE",
      "2.43.0",
      path.join(bin, "git"),
      "/usr/lib/git-core",
    ])
    expect(readdirSync(home)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Intent: a concurrent Git config edit cannot be lost, and normal termination releases only the installer's lock.
it("holds the Git lock after reading and releases its own lock on termination", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "crew-signing-lock-"))
  let child: ChildProcess | undefined
  try {
    const home = path.join(root, "home")
    mkdirSync(home)
    const key = path.join(root, "key")
    expect(
      spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
        .status,
    ).toBe(0)
    const privateKey = readFileSync(key, "utf8")
    const config = path.join(home, ".gitconfig.local")
    const lock = `${config}.lock`
    writeFileSync(config, "[user]\n signingkey = before\n")
    const hook = path.join(root, "hooks")
    mkdirSync(hook)
    writeFileSync(
      path.join(hook, "sitecustomize.py"),
      `import os, pathlib, signal, sys\noriginal_read = pathlib.Path.read_text\noriginal_lstat = pathlib.Path.lstat\npaused = False\ndef read_text(self, *args, **kwargs):\n    global paused\n    value = original_read(self, *args, **kwargs)\n    if os.environ.get('CREW_TEST_CLEANUP') != '1' and str(self) == os.environ['CREW_TEST_CONFIG'] and not paused:\n        paused = True\n        sys.stdout.write('config-read\\n')\n        sys.stdout.flush()\n        os.read(3, 1)\n    return value\ndef lstat(self, *args, **kwargs):\n    if os.environ.get('CREW_TEST_CLEANUP') == '1' and str(self) == os.environ['CREW_TEST_CONFIG'] + '.lock':\n        sys.stdout.write('cleanup-start\\n')\n        sys.stdout.flush()\n        os.kill(os.getpid(), signal.SIGTERM)\n    return original_lstat(self, *args, **kwargs)\npathlib.Path.read_text = read_text\npathlib.Path.lstat = lstat\n`,
    )
    const start = async () => {
      child = spawn("python3", [script, home], {
        env: {
          ...process.env,
          HOME: home,
          PYTHONPATH: hook,
          CREW_TEST_CONFIG: path.join(realpathSync(home), ".gitconfig.local"),
        },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      })
      child.stderr!.resume()
      const exited = once(child, "exit")
      const ready = once(child.stdout!, "data")
      child.stdin!.end(privateKey)
      const marker = await Promise.race([
        ready.then(([data]) => data.toString()),
        exited.then(() => {
          throw new Error("Installer exited before reading the config")
        }),
      ])
      expect(marker).toBe("config-read\n")
      return { process: child, exited }
    }
    const gitEdit = (value: string) =>
      spawnSync("git", ["config", "--file", config, "user.signingkey", value], {
        encoding: "utf8",
      })
    const active = await start()
    expect(gitEdit("during").status).not.toBe(0)
    ;(active.process.stdio[3] as NodeJS.WritableStream).write("x")
    expect((await active.exited)[0]).toBe(0)
    expect(gitEdit("after").status).toBe(0)
    expect(readFileSync(config, "utf8")).toContain("signingkey = after")

    const cancelled = await start()
    cancelled.process.kill("SIGTERM")
    expect((await cancelled.exited)[0]).not.toBe(0)
    expect(existsSync(lock)).toBe(false)
    expect(gitEdit("after-cancellation").status).toBe(0)

    const replaced = await start()
    rmSync(lock)
    writeFileSync(lock, "another Git writer")
    replaced.process.kill("SIGTERM")
    expect((await replaced.exited)[0]).not.toBe(0)
    expect(readFileSync(lock, "utf8")).toBe("another Git writer")
    rmSync(lock)

    child = spawn("python3", [script, home], {
      env: {
        ...process.env,
        HOME: home,
        PYTHONPATH: hook,
        CREW_TEST_CONFIG: path.join(realpathSync(home), ".gitconfig.local"),
        CREW_TEST_CLEANUP: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let output = ""
    child.stdout!.on("data", (chunk) => {
      output += chunk.toString()
    })
    child.stderr!.resume()
    const cleanupExited = once(child, "close")
    child.stdin!.end(privateKey)
    expect((await cleanupExited)[0]).not.toBe(0)
    expect(output).toContain("cleanup-start\n")
    expect(existsSync(lock)).toBe(false)
    expect(gitEdit("after-cleanup").status).toBe(0)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit")
      child.kill("SIGTERM")
      await exited
    }
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

// Intent: the optional 1Password field may be absent or invalid without overwriting signing settings.
it("leaves the existing signing configuration in place when the key is absent or invalid", () => {
  const root = mkdtempSync(path.join(tmpdir(), "crew-signing-missing-"))
  try {
    const local = path.join(root, ".gitconfig.local")
    const original = "[user]\n signingkey = personal-key\n"
    writeFileSync(local, original)
    const absent = spawnSync("python3", [script, root], {
      input: "",
      encoding: "utf8",
    })
    expect(absent.status).toBe(0)
    expect(absent.stdout.trim()).toBe("SKIPPED")
    let seed = 0x91b5
    for (let i = 0; i < 16; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const invalidKey = `-----BEGIN OPENSSH PRIVATE KEY-----\ninvalid-${seed.toString(16)}\n-----END OPENSSH PRIVATE KEY-----\n`
      const invalid = spawnSync("python3", [script, root], {
        input: invalidKey,
        encoding: "utf8",
      })
      expect(invalid.status).not.toBe(0)
      expect(invalid.stdout + invalid.stderr).not.toContain(
        `invalid-${seed.toString(16)}`,
      )
      expect(readFileSync(local, "utf8")).toBe(original)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * The joined Mac as far as the part reads it: the agent file that names the app's copy, and that copy's Git, a launcher
 * that runs only the tree INFINITARY_GIT_DIR names.
 */
const standInJoinedApp = (home: string, app: string) => {
  const resources = path.join(app, "Contents/Resources")
  const arch = machine() === "x86_64" ? "x64" : machine()
  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" })
  for (const [file, run] of [
    ["git-bin/git", '"${INFINITARY_GIT_DIR:?}/bin/git"'],
    [`git/darwin-${arch}/bin/git`, `"${git.stdout.trim()}"`],
  ]) {
    const target = path.join(resources, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, `#!/bin/sh\nexec ${run} "$@"\n`, { mode: 0o755 })
  }
  const agent = path.join(
    home,
    "Library/LaunchAgents/com.getinfinitary.infinitary.work.plist",
  )
  mkdirSync(path.dirname(agent), { recursive: true })
  writeFileSync(
    agent,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>${path.join(app, "Contents/MacOS/Infinitary")}</string></array></dict></plist>`,
  )
}

// Intent: the named part restores and verifies a signing key without printing it, and a second run
// with the key already in place changes nothing. The key takes main's own route to Ansible
// (runPlaybook, a descriptor on Linux), in a Node process of its own so that its output can be read.
needsAnsible(it)(
  "runs the real signing part against a disposable home",
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "crew-signing-part-"))
    try {
      const home = path.join(root, "home")
      mkdirSync(home)
      const key = path.join(root, "key")
      const generated = spawnSync("ssh-keygen", [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-f",
        key,
      ])
      expect(generated.status).toBe(0)
      const privateKey = readFileSync(key, "utf8")
      writeFileSync(
        path.join(home, ".gitconfig"),
        "[commit]\n gpgsign = false\n[gpg]\n format = openpgp\n[user]\n name = Test\n email = test@example.test\n[include]\n path = ~/.gitconfig.local\n",
      )
      writeFileSync(
        path.join(home, ".gitconfig.local"),
        "[user]\n signingkey = personal-key\n",
      )
      standInJoinedApp(home, path.join(root, "Infinitary.app"))
      const installed = path.join(home, ".ssh/infinitary_crew_signing_ed25519")
      for (const changed of [1, 0]) {
        const result = spawnSync(
          process.execPath,
          [
            "-e",
            `require("esbuild-register/dist/node").register()
            require("./playbook").runPlaybook(
              require("node:path").resolve("../src/deployment/part.yml"),
              "localhost",
              { ansible_connection: "local", mac_mini_part: "crew-signing", admin_home: process.env.HOME },
              { crew_signing_key: require("node:fs").readFileSync(process.argv[1], "utf8").trim() },
            ).catch((error) => { console.log(error.message); process.exit(1) })`,
            key,
          ],
          {
            cwd: path.join(__dirname, ".."),
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: home,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
              ANSIBLE_NOCOLOR: "1",
              ANSIBLE_LOCAL_TEMP: path.join(root, "ansible-local"),
              ANSIBLE_REMOTE_TEMP: path.join(root, "ansible-remote"),
              HOME_OPS_NOTES: path.join(root, "notes"),
            },
            timeout: 40_000,
          },
        )
        expect(
          (result.stdout + result.stderr).includes(privateKey.split("\n")[1]),
        ).toBe(false)
        expect(result.status).toBe(0)
        expect(result.stdout).toContain(
          "Verify the Infinitary crew signing key",
        )
        expect(result.stdout).toMatch(new RegExp(`changed=${changed}\\b`))
        expect(readFileSync(installed, "utf8") === privateKey).toBe(true)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  90_000,
)
