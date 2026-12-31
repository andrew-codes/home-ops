import { describe, expect, test } from "@jest/globals"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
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
import { join } from "node:path"
import { text } from "node:stream/consumers"
import sh from "shelljs"
import { buildPlaybookCommand, runPlaybook } from "../src/index"
import { needsAnsible } from "../testing/needs-ansible"

/** A machine as savedHost gives it. No test here has a server at its address. */
const machine = {
  machine: "stand-in",
  address: "192.0.2.1",
  hostKey: `ssh-ed25519 ${Buffer.from(`\0\0\0\x0bssh-ed25519\0\0\0 ${"k".repeat(32)}`, "latin1").toString("base64")}`,
}

/** Puts an ssh in the folder that gets no answer, as when the machine is off: the play then starts. */
const standInSsh = (folder: string): void =>
  writeFileSync(join(folder, "ssh"), "#!/bin/sh\nexit 255\n", { mode: 0o755 })

const extraVarsOf = (command: string): Record<string, unknown> =>
  JSON.parse(command.match(/--extra-vars '(.*?)' /)![1])

describe("buildPlaybookCommand", () => {
  test("pins the python interpreter when no vars are given", () => {
    const command = buildPlaybookCommand("play.yml", ["10.0.0.1"])

    expect(command).toContain(
      `--extra-vars '{"ansible_python_interpreter":"/usr/bin/python3"}'`,
    )
    expect(command).toContain(`--inventory "10.0.0.1,"`)
  })

  test("keeps caller vars alongside the pinned interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a", "b"], {
      observability_host: "10.0.0.2",
    })

    expect(command).toContain(`"ansible_python_interpreter":"/usr/bin/python3"`)
    expect(command).toContain(`"observability_host":"10.0.0.2"`)
    expect(command).toContain(`--inventory "a,b,"`)
  })

  test("lets a caller override the interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a"], {
      ansible_python_interpreter: "/usr/bin/python3.11",
    })

    expect(command).toContain(
      `"ansible_python_interpreter":"/usr/bin/python3.11"`,
    )
    expect(command).not.toContain(`"/usr/bin/python3"`)
  })

  test("passes the private key when given", () => {
    expect(buildPlaybookCommand("play.yml", ["a"], {}, "/k")).toContain(
      "--private-key /k",
    )
  })
})

describe("secret variable names", () => {
  test("each becomes an extra var that reads its value from the environment", () => {
    const vars = extraVarsOf(
      buildPlaybookCommand("play.yml", ["a"], { user: "dev" }, undefined, [
        "windows_password",
      ]),
    )

    expect(vars).toEqual({
      ansible_python_interpreter: "/usr/bin/python3",
      user: "dev",
      windows_password: `{{ (lookup("ansible.builtin.env", "HA_ANSIBLE_SECRET_VARS") | from_json)["windows_password"] }}`,
    })
  })

  test.each([`a"b`, "x }}{{ y", "1st", "crew-key", "a'b", ""])(
    "refuses %p, which is not an Ansible variable name",
    (name) => {
      expect(() =>
        buildPlaybookCommand("play.yml", ["a"], {}, undefined, [name]),
      ).toThrow("is not a valid Ansible variable name")
    },
  )
})

describe("runPlaybook with a stand-in ansible-playbook", () => {
  const password =
    "pa'ss\"word $(touch /tmp/pwned) {{ 7*7 }} tskey-NotReal-1a2b"
  const key = "ssh-ed25519 AAAAStandInNotReal c{{ lookup('pipe', 'id') }}"

  // Writes what it was given to $RECORD, with the files in $TMPDIR and $HOME that hold
  // $NEEDLE while it runs, then ends with exit code $ENDING or, for a signal, runs
  // until the test stops it.
  const ansiblePlaybook = `#!/bin/sh
{
  printf '%s\\n' "$*"
  printf '%s\\n' "$HA_ANSIBLE_SECRET_VARS"
  grep -rlF -e "$NEEDLE" "$TMPDIR" "$HOME" 2>/dev/null || true
} > "$RECORD.part"
mv "$RECORD.part" "$RECORD"
case "$ENDING" in SIG*) exec sleep 60 ;; *) exit "$ENDING" ;; esac
`
  // Loads src/index.ts the way the nx invoke executor loads a deploy script.
  const deployScript = `
    require("esbuild-register/dist/node").register()
    require("./src/index.ts")
      .runPlaybook("play.yml", [${JSON.stringify(machine)}], { user: "dev" }, undefined, {
        windows_password: ${JSON.stringify(password)},
        keys: [{ __ansible_unsafe: ${JSON.stringify(key)} }],
        product_key: undefined,
      })
      .then(() => process.exit(0), () => process.exit(1))
  `

  test("passes a playbook path with spaces and an apostrophe as one argument", async () => {
    const directory = mkdtempSync(join(tmpdir(), "run playbook-"))
    const bin = join(directory, "bin")
    const record = join(directory, "args.txt")
    const playbook = join(directory, "operator's playbook.yml")
    mkdirSync(bin)
    standInSsh(bin)
    writeFileSync(
      join(bin, "ansible-playbook"),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$RECORD"\n',
      { mode: 0o755 },
    )
    const previousPath = process.env.PATH
    const previousRecord = process.env.RECORD
    process.env.PATH = `${bin}:${previousPath}`
    process.env.RECORD = record
    try {
      await runPlaybook(playbook, [machine])
      expect(readFileSync(record, "utf8").trimEnd().split("\n").at(-1)).toBe(
        playbook,
      )
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      if (previousRecord === undefined) delete process.env.RECORD
      else process.env.RECORD = previousRecord
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  test("sets no secrets variable when there are no secrets", async () => {
    const directory = mkdtempSync(join(tmpdir(), "run-playbook-"))
    const bin = join(directory, "bin")
    const record = join(directory, "record.txt")
    mkdirSync(bin)
    standInSsh(bin)
    writeFileSync(join(bin, "ansible-playbook"), ansiblePlaybook, {
      mode: 0o755,
    })
    const settings = {
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: directory,
      HOME: directory,
      RECORD: record,
      NEEDLE: "not used",
      ENDING: "0",
    }
    const previous = Object.fromEntries(
      Object.keys(settings).map((name) => [name, process.env[name]]),
    )
    Object.assign(process.env, settings)
    try {
      await runPlaybook("play.yml", [machine])

      const [commandLine, environment] = readFileSync(record, "utf8").split(
        "\n",
      )
      expect(commandLine).toContain("play.yml")
      expect(environment).toBe("")
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  // HOO-1506, "Print no address": the Windows CI probe runs its playbooks quietly.
  test.each([0, 3])(
    "prints neither its hosts nor what a quiet play says, when the play ends with %i",
    async (ending) => {
      const directory = mkdtempSync(join(tmpdir(), "run-playbook-"))
      standInSsh(directory)
      writeFileSync(
        join(directory, "ansible-playbook"),
        `#!/bin/sh\necho "ok: [192.0.2.1]"\necho "connect to host 192.0.2.1 port 22" >&2\nexit ${ending}\n`,
        { mode: 0o755 },
      )
      const child = spawn(
        process.execPath,
        [
          "-e",
          `require("esbuild-register/dist/node").register()
          require("./src/index.ts")
            .runPlaybook("play.yml", [${JSON.stringify(machine)}], {}, undefined, {}, { quiet: true })
            .then(() => process.exit(0), (error) => (console.error(error.message), process.exit(1)))`,
        ],
        {
          cwd: join(__dirname, ".."),
          env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
        },
      )
      try {
        const [output, errors, [code]] = await Promise.all([
          text(child.stdout),
          text(child.stderr),
          once(child, "exit"),
        ])
        expect(code).toBe(ending ? 1 : 0)
        expect(output).toContain("play.yml")
        expect(output + errors).not.toContain("192.0.2.1")
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000,
  )

  // The rule this holds: however a run ends, SIGKILL included, no file holds the
  // secrets, before or after the end, and no command line carries them.
  test.each([
    { ending: "0", exitCode: 0, signal: null },
    { ending: "3", exitCode: 1, signal: null },
    { ending: "SIGINT", exitCode: null, signal: "SIGINT" },
    { ending: "SIGTERM", exitCode: null, signal: "SIGTERM" },
    { ending: "SIGHUP", exitCode: null, signal: "SIGHUP" },
    { ending: "SIGKILL", exitCode: null, signal: "SIGKILL" },
  ])(
    "hands over the secrets in the environment only, when the run ends with $ending",
    async ({ ending, exitCode, signal }) => {
      const directory = mkdtempSync(join(tmpdir(), "run-playbook-"))
      const bin = join(directory, "bin")
      const temp = join(directory, "tmp")
      const home = join(directory, "home")
      const record = join(directory, "record.txt")
      mkdirSync(bin)
      standInSsh(bin)
      mkdirSync(temp)
      mkdirSync(home)
      writeFileSync(join(bin, "ansible-playbook"), ansiblePlaybook, {
        mode: 0o755,
      })
      const child = spawn(process.execPath, ["-e", deployScript], {
        cwd: join(__dirname, ".."),
        // Its own process group, so the stand-in can be stopped with it.
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMPDIR: temp,
          HOME: home,
          RECORD: record,
          NEEDLE: "tskey-NotReal-1a2b",
          ENDING: ending,
        },
      })
      const ended = once(child, "exit")
      try {
        if (signal) {
          while (!existsSync(record) && child.exitCode === null) {
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
          child.kill(signal as NodeJS.Signals)
        }

        expect(await ended).toEqual([exitCode, signal])
        const [commandLine, environment, ...filesWithSecret] = readFileSync(
          record,
          "utf8",
        )
          .trimEnd()
          .split("\n")
        expect(commandLine).not.toContain("tskey-NotReal")
        expect(commandLine).not.toContain("AAAAStandInNotReal")
        expect(JSON.parse(environment)).toEqual({
          windows_password: password,
          keys: [key],
        })
        expect(filesWithSecret).toEqual([])
        // A run that is killed cannot remove the folder of its host key check, which holds public keys.
        const left = readdirSync(temp, { recursive: true, encoding: "utf8" })
        expect(
          left.filter(
            (name) =>
              !/^ssh-pin-\w+(\/known_hosts(\/192\.0\.2\.1)?)?$/.test(name),
          ),
        ).toEqual([])
        if (signal === null) expect(left).toEqual([])
        expect(readdirSync(home)).toEqual([])
      } finally {
        try {
          process.kill(-child.pid!, "SIGKILL")
        } catch {
          // ESRCH: the group is already gone.
        }
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000,
  )
})

// The rule this holds: runPlaybook with a signal settles only when nothing it started runs any more, so
// what the caller does next (the cluster join takes a key away) never races the play.
describe("runPlaybook with a signal", () => {
  // A play with a worker of its own. It writes both process ids, ends the way $ON_INT says when it is
  // interrupted, and otherwise runs until the test ends. A shell starts its background programs with
  // SIGINT ignored, which sleep keeps and node resets.
  const longPlay = `#!/bin/sh
case "$ON_INT" in
  ignore) trap '' INT; sleep 60 & ;;
  *) trap 'sleep 0.3; echo cleaned > "$RECORD.cleaned"; exit 1' INT; "$NODE" -e 'setTimeout(() => {}, 60000)' & ;;
esac
echo "$$ $!" > "$RECORD.part"; mv "$RECORD.part" "$RECORD"
wait
`
  const runs = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const inFolder = async (
    playbookProgram: string,
    env: Record<string, string>,
    use: (record: string) => Promise<void>,
  ): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), "run-playbook-signal-"))
    const record = join(directory, "record")
    standInSsh(directory)
    writeFileSync(join(directory, "ansible-playbook"), playbookProgram, {
      mode: 0o755,
    })
    const previous = { ...process.env }
    Object.assign(process.env, env, {
      PATH: `${directory}:${process.env.PATH}`,
      RECORD: record,
    })
    try {
      await use(record)
    } finally {
      process.env = previous
      rmSync(directory, { recursive: true, force: true })
    }
  }
  const started = async (record: string): Promise<number[]> => {
    while (!existsSync(record)) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return readFileSync(record, "utf8").trim().split(" ").map(Number)
  }

  test.each([
    ["resolves", "0", undefined],
    ["rejects", "3", "ansible-playbook ended with status 3"],
  ])(
    "%s as the play ends with status %s when nothing interrupts it",
    async (_how, status, failure) => {
      await inFolder(`#!/bin/sh\nexit ${status}\n`, {}, async () => {
        const run = runPlaybook("p.yml", [machine], {}, undefined, undefined, {
          signal: new AbortController().signal,
        })
        if (failure) await expect(run).rejects.toThrow(failure)
        else await expect(run).resolves.toBeUndefined()
      })
    },
  )

  test("starts nothing when it is already interrupted", async () => {
    await inFolder(longPlay, {}, async (record) => {
      await expect(
        runPlaybook("p.yml", [machine], {}, undefined, undefined, {
          signal: AbortSignal.abort(new Error("stopped before")),
        }),
      ).rejects.toThrow("stopped before")
      expect(existsSync(record)).toBe(false)
    })
  })

  test.each([
    ["a play that cleans up first", "cleanup"],
    ["a play and a worker that ignore the interrupt", "ignore"],
  ])(
    "waits for %s to be gone before it rejects with the reason",
    async (_what, onInt) => {
      const env = { ON_INT: onInt, NODE: process.execPath }
      await inFolder(longPlay, env, async (record) => {
        const stopped = new AbortController()
        const run = runPlaybook("p.yml", [machine], {}, undefined, undefined, {
          signal: stopped.signal,
        }).catch((error: Error) => error)
        const pids = await started(record)
        expect(pids.every(runs)).toBe(true)

        stopped.abort(new Error("the join was interrupted"))

        expect(((await run) as Error).message).toBe("the join was interrupted")
        expect(pids.filter(runs)).toEqual([])
        if (onInt === "cleanup") {
          expect(existsSync(`${record}.cleaned`)).toBe(true)
        }
      })
    },
    30_000,
  )

  test("leads a process group of its own, so the terminal's Ctrl-C reaches it only through the signal", async () => {
    await inFolder(
      `#!/bin/sh\nps -o pgid= -p $$ | tr -d ' ' > "$RECORD.part"; echo $$ >> "$RECORD.part"; mv "$RECORD.part" "$RECORD"\n`,
      {},
      async (record) => {
        await runPlaybook("p.yml", [machine], {}, undefined, undefined, {
          signal: new AbortController().signal,
        })
        const [group, pid] = readFileSync(record, "utf8").trim().split("\n")
        expect(group).toBe(pid)
      },
    )
  })
})

// The rule this holds: a play that cleans up runs to its end although nx stops the task, which ends every
// program below it, then the task itself, and closes the pipe their output went to.
describe("runPlaybook uninterruptible", () => {
  // It ends at the first line it cannot write, as ansible-playbook does.
  const talkingPlay = `#!/bin/sh
echo $$ > "$RECORD.part"; mv "$RECORD.part" "$RECORD"
for step in 1 2 3 4 5; do sleep 0.3; echo "step $step"; done
echo done > "$RECORD.done"
exit "$ENDING"
`
  const deployScript = `
    require("esbuild-register/dist/node").register()
    require("./src/index.ts")
      .runPlaybook("p.yml", [${JSON.stringify(machine)}], {}, undefined, undefined, { uninterruptible: true })
      .then(() => console.log("play ended well"), (error) => console.log(error.message))
  `
  const below = (root: number): number[] => {
    const processes = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
    const found = [root]
    for (const parent of found) {
      found.push(
        ...processes.filter(([, ppid]) => ppid === parent).map(([pid]) => pid),
      )
    }
    return found
  }
  const appears = async (file: string): Promise<void> => {
    while (!existsSync(file)) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const start = (ending: string, play = talkingPlay) => {
    const directory = mkdtempSync(join(tmpdir(), "run-playbook-to-its-end-"))
    const record = join(directory, "record")
    standInSsh(directory)
    writeFileSync(join(directory, "ansible-playbook"), play, { mode: 0o755 })
    const task = spawn(process.execPath, ["-e", deployScript], {
      cwd: join(__dirname, ".."),
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        RECORD: record,
        ENDING: ending,
      },
    })
    return { directory, record, task }
  }

  test.each([
    ["0", "play ended well"],
    ["3", "ansible-playbook ended with status 3"],
  ])(
    "shows the output and settles as the play ends with status %s",
    async (ending, said) => {
      const { directory, task } = start(ending)
      try {
        const output = await text(task.stdout)
        expect(output).toContain("step 5")
        expect(output).toContain(said)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000,
  )

  // The signal that ends the shell around a play leaves no status, whatever the play itself did.
  test.each([
    ["once, and runs the play again", 1, "play ended well"],
    ["each time, and gives up", 3, "ansible-playbook ended with no status"],
  ])(
    "meets a signal that ends the play's shell %s",
    async (_what, cutOff, said) => {
      const { directory, record, task } = start(
        "0",
        `#!/bin/sh
echo run >> "$RECORD"
[ "$(wc -l < "$RECORD")" -gt ${cutOff} ] || kill -KILL $PPID
`,
      )
      try {
        expect(await text(task.stdout)).toContain(said)
        const runs = readFileSync(record, "utf8").trim().split("\n")
        expect(runs).toHaveLength(Math.min(cutOff + 1, 3))
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test("goes on to its end when the task that started it is killed with everything below it", async () => {
    const { directory, record, task } = start("0")
    try {
      await appears(record)
      const play = Number(readFileSync(record, "utf8"))
      const killed = below(task.pid!)
      for (const pid of killed) process.kill(pid, "SIGKILL")
      task.stdout.destroy()

      expect(killed).not.toContain(play)
      expect(existsSync(`${record}.done`)).toBe(false)
      await appears(`${record}.done`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)
})

needsAnsible(describe)("runPlaybook with Ansible", () => {
  test("each secret reaches the play exactly as given, never read as a template", async () => {
    const directory = mkdtempSync(join(tmpdir(), "run-playbook-ansible-"))
    const out = join(directory, "received.json")
    const playbook = join(directory, "play.yml")
    writeFileSync(
      playbook,
      `- hosts: all
  connection: local
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        dest: "{{ out }}"
        content: >-
          {{ {"password": password, "signing_key": signing_key,
              "keys": keys, "keys_type": keys | type_debug,
              "product_key": product_key | default("not given")} | to_json }}
`,
    )
    const signingKey = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAAStandInNotReal",
      "-----END OPENSSH PRIVATE KEY-----",
      "",
    ].join("\n")
    const password = `p'a"s$(id){{ 7*7 }}{% raw %}\\`
    const comment = "ssh-ed25519 AAAAStandIn c{{ lookup('pipe', 'id') }}"
    // Ansible's own temporary folders, in this test's folder.
    const settings = {
      ANSIBLE_LOCAL_TEMP: join(directory, "local-tmp"),
      ANSIBLE_REMOTE_TEMP: join(directory, "remote-tmp"),
      ANSIBLE_LOCALHOST_WARNING: "False",
    }
    const previous = Object.fromEntries(
      Object.keys(settings).map((name) => [name, process.env[name]]),
    )
    Object.assign(process.env, settings)
    try {
      await runPlaybook(
        playbook,
        { playChecks: ["localhost"] },
        {
          ansible_python_interpreter: sh.which("python3")!.toString(),
          out,
        },
        undefined,
        {
          password,
          signing_key: signingKey,
          keys: [{ __ansible_unsafe: comment }, "ssh-ed25519 AAAAPlain"],
          product_key: undefined,
        },
      )

      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
        password,
        signing_key: signingKey,
        keys: [comment, "ssh-ed25519 AAAAPlain"],
        keys_type: "list",
        product_key: "not given",
      })
      expect(process.env.HA_ANSIBLE_SECRET_VARS).toBeUndefined()
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(directory, { recursive: true, force: true })
    }
  }, 120_000)

  // apps/pve logs in with ansible_password among its secrets, a connection variable
  // Ansible reads before any task runs.
  test("a password given as ansible_password reaches the ssh login exactly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "run-playbook-ssh-login-"))
    const bin = join(directory, "bin")
    mkdirSync(bin)
    const record = join(directory, "password")
    const playbook = join(directory, "play.yml")
    writeFileSync(
      playbook,
      `- hosts: all
  gather_facts: false
  tasks:
    - ansible.builtin.ping:
`,
    )
    // Stand-ins for the two ways Ansible hands ssh a password: through ssh's askpass
    // helper (ansible-core 2.19 and later), or `sshpass -d<fd>` reading it from a
    // descriptor (earlier versions). Each records the password, then fails as ssh does.
    writeFileSync(
      join(bin, "ssh"),
      `#!/bin/sh
[ -n "$SSH_ASKPASS" ] && "$SSH_ASKPASS" "nobody@127.0.0.1's password: " > "$STANDIN_RECORD"
exit 255
`,
      { mode: 0o755 },
    )
    writeFileSync(
      join(bin, "sshpass"),
      `#!/bin/sh
case "$1" in -d*) fd="\${1#-d}" ;; *) exit 0 ;; esac
IFS= read -r password < "/dev/fd/$fd"
printf '%s' "$password" > "$STANDIN_RECORD"
exit 255
`,
      { mode: 0o755 },
    )
    const password = `p'a"s$(id){{ 7*7 }}{% raw %}\\`
    const settings = {
      PATH: `${bin}:${process.env.PATH}`,
      STANDIN_RECORD: record,
      ANSIBLE_LOCAL_TEMP: join(directory, "local-tmp"),
    }
    const previous = Object.fromEntries(
      Object.keys(settings).map((name) => [name, process.env[name]]),
    )
    Object.assign(process.env, settings)
    try {
      await expect(
        runPlaybook(
          playbook,
          [machine],
          { ansible_connection: "ssh", ansible_user: "nobody" },
          undefined,
          { ansible_password: password },
        ),
      ).rejects.toThrow()

      expect(readFileSync(record, "utf8")).toEqual(password)
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(directory, { recursive: true, force: true })
    }
  }, 120_000)
})
