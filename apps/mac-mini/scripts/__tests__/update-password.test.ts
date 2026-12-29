import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { holdPort } from "@ha/configure-jest/src/hold-port"
import {
  ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process"
import net from "node:net"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"

const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "update-play.yml")

// A canary stands for the admin password: it is as long and as odd as one, and nothing else ever contains it.
const canary = "Kc9!canary-4f1d/7Qz+only-for-the-test"

// What `softwareupdate` prints for a pending macOS 27 update and for none (read from a Mac).
const pendingListing = [
  "Software Update Tool",
  "",
  "Finding available software",
  "Software Update found the following new or updated software:",
  "* Label: macOS Tahoe 27.4-27E100",
  "\tTitle: macOS Tahoe 27.4, Version: 27.4, Size: 5000000KiB, Recommended: YES, Action: restart,",
  "",
].join("\n")

type Mode =
  | "installs"
  | "install-fails"
  | "install-hangs"
  | "listing-fails"
  | "nothing-pending"
  | "after-install-unreadable"
  | "interrupted-after-install"
  | "finished-earlier"
  | "failed-earlier"
  | "rc-written-late"
  | "state-unreadable"
  | "resume-running"
  | "resume-beside-another-installer"
  | "another-installer-before-start"
  | "another-installer-during-install"
  | "state-names-no-wrapper"
  | "wrapper-gone"
  | "wrapper-pid-reused"
  | "wrapper-lost-during-install"
  | "wrapper-starts-late"
  | "starter-stopped-before-naming"
  | "update-gone-before-rc"
  | "orphan-ends-after-first-listing"
  | "orphan-ends-after-second-listing"
  | "start-shell-outlives-its-deploy"
  | "boot-probe-fails"
  | "boot-probe-empty"

// A softwareupdate that behaves like the real one where it matters here: it takes the password on
// stdin, keeps its arguments, and a successful install "restarts" the Mac by moving the boot time.
const stub = (directory: string, mode: Mode) => {
  const bin = path.join(directory, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(directory, "boot"), "1000\n")
  writeFileSync(
    path.join(directory, "pending.txt"),
    [
      "nothing-pending",
      "interrupted-after-install",
      "finished-earlier",
      "state-unreadable",
      "resume-beside-another-installer",
    ].includes(mode)
      ? "Software Update Tool\n\nFinding available software\nNo new software available.\n"
      : pendingListing,
  )
  writeFileSync(
    path.join(bin, "softwareupdate"),
    `#!/bin/sh
d=${JSON.stringify(directory)}
case "$1" in
  -l)
    ${mode === "listing-fails" ? 'echo "Software Update Tool: could not reach the update server"; exit 1' : 'cat "$d/pending.txt"'}
    ${mode.startsWith("orphan-ends-after-") ? `n=$(($(cat "$d/listings" 2>/dev/null || echo 0) + 1)); echo "$n" > "$d/listings"; if test "$n" -eq ${mode === "orphan-ends-after-first-listing" ? 1 : 2} && grep -q "Label:" "$d/pending.txt"; then kill "$(cat "$d/other.pid")"; k=0; until grep -q "No new software" "$d/pending.txt" || test "$k" -ge 100; do k=$((k + 1)); sleep 0.05; done; fi` : ""}
    ;;
  --install)
    echo $$ > "$d/installer.pid"
    echo $$ >> "$d/installs.log"
    echo "$@" > "$d/argv.txt"
    cat > "$d/stdin.txt"
    ${mode === "install-fails" ? 'echo "Install failed: authentication was refused"; exit 1' : ""}
    ${mode === "install-hangs" ? "sleep 60" : ""}
    ${mode === "wrapper-lost-during-install" ? 'if ! test -e "$d/wrapper-lost"; then touch "$d/wrapper-lost"; kill -9 $PPID; exit 1; fi' : ""}
    ${mode === "update-gone-before-rc" ? `if ! test -e "$d/wrapper-lost"; then touch "$d/wrapper-lost"; printf 'Software Update Tool\\n\\nFinding available software\\nNo new software available.\\n' > "$d/pending.txt"; kill -9 $PPID; exit 0; fi` : ""}
    ${mode === "another-installer-during-install" ? '"$d/other/softwareupdate" 60 </dev/null >/dev/null 2>&1 & echo $! > "$d/other.pid"' : ""}
    ${
      mode === "after-install-unreadable"
        ? `printf 'Software Update Tool\\n\\nFinding available software\\n* Label: macOS Tahoe 27.4-27E100\\n' > "$d/pending.txt"`
        : `printf 'Software Update Tool\\n\\nFinding available software\\nNo new software available.\\n' > "$d/pending.txt"`
    }
    ;;
esac
`,
  )
  chmodSync(path.join(bin, "softwareupdate"), 0o755)
  // The deployed task looks for any softwareupdate on the computer, and a test run beside this one
  // has stand-ins of that name. This pgrep asks the real one and keeps the processes whose command
  // line names this test's folder, as every stand-in's does. One that ended between the two looks
  // is not listed. A look that fails or lists nothing exits 3, because 1 would say that none runs.
  // ps takes -A because macOS's legacy command mode reads -e as "show environments". The case
  // pattern opens with "(" because macOS's sh is bash 3.2, where a lone ")" ends the "$(" around it.
  writeFileSync(
    path.join(bin, "pgrep"),
    `#!/bin/sh
own=\${0%/bin/pgrep}
PATH=\${PATH#"$own/bin:"}
found=$(pgrep "$@") || exit
processes=$(ps -Aww -o pid= -o command=) && test -n "$processes" || exit 3
kept=$(printf '%s\\n' "$processes" | while read -r pid command; do
  case "$command" in (*"$own/"*) printf '%s\\n' "$found" | grep -x "$pid" ;; esac
done)
test -n "$kept" && echo "$kept"
`,
    { mode: 0o755 },
  )
  // An installer another process started. pgrep finds a process by the name it was started under.
  // On macOS a link gives sleep that name, and a script runs under its interpreter's name. On Linux a
  // script runs under its own name, and a link to sleep does not run where sleep is the Rust coreutils
  // of Ubuntu 26.04, which refuse a name that is not their own.
  mkdirSync(path.join(directory, "other"))
  const otherInstaller = path.join(directory, "other", "softwareupdate")
  if (process.platform === "darwin") symlinkSync("/bin/sleep", otherInstaller)
  else
    writeFileSync(otherInstaller, "#!/usr/bin/perl\nsleep $ARGV[0];\n", {
      mode: 0o755,
    })
  return bin
}

// Each poll of the wait task makes and removes Ansible's module files under the run's temporary
// folders, so a folder or file listed here may be gone by the time it is read. One that is gone
// holds nothing at that moment; any other error still fails the test.
const emptyIfGone = <T>(read: () => T, empty: T): T => {
  try {
    return read()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty
    throw error
  }
}

const filesUnder = (directory: string): string[] =>
  emptyIfGone(
    () => readdirSync(directory, { withFileTypes: true }),
    [],
  ).flatMap((entry) => {
    const full = path.join(directory, entry.name)
    return entry.isDirectory() ? filesUnder(full) : [full]
  })

const textOf = (file: string): string =>
  emptyIfGone(
    () => (statSync(file).isFile() ? readFileSync(file, "utf8") : ""),
    "",
  )

const isGone = (pid: number) => {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
    throw error
  }
}

// The stand-in installer sleeps in the hanging case; it must not outlive its test. A killed process
// counts as ended only once it is reaped.
const stopInstaller = (directory: string) => {
  for (const pidFile of ["installer.pid", "other.pid"].map((name) =>
    path.join(directory, name),
  )) {
    if (!existsSync(pidFile)) continue
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    try {
      process.kill(pid, "SIGKILL")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") continue
      throw error
    }
    waitUntil(() => isGone(pid), `the end of the stand-in process ${pid}`)
  }
}

const prepare = (directory: string, mode: Mode) => {
  const bin = stub(directory, mode)
  // Ansible's reboot module refuses a local connection, so the copy under test restarts with the
  // stub's own command instead; every other task is the deployed one.
  const copy = path.join(directory, "deployment")
  cpSync(deployment, copy, { recursive: true, dereference: true })
  const updateTasks = path.join(copy, "tasks", "macos-update.yml")
  let patched = readFileSync(updateTasks, "utf8").replace(
    /ansible\.builtin\.reboot:[\s\S]*?post_reboot_delay:[^\n]*\n/,
    'ansible.builtin.shell: "{{ macos_restart_command }}"\n',
  )
  if (mode === "rc-written-late") {
    // The wrapper stays between the installer's end and writing its exit status for five seconds,
    // longer than a poll, while no softwareupdate runs.
    const slowed = patched.replace("rc=$?; echo", "rc=$?; sleep 5; echo")
    if (slowed === patched)
      throw new Error("the wrapper's exit status step was not found")
    patched = slowed
  }
  // The wrapper is slow to start: three seconds pass between its fork and its first step.
  if (mode === "wrapper-starts-late") {
    // A replacement function, because a replacement string reads "$" specially.
    const late = patched.replace(
      "state=$1; shift;",
      () => "state=$1; shift; sleep 3;",
    )
    if (late === patched)
      throw new Error("the wrapper's first step was not found")
    patched = late
  }
  // The first run's start shell is stopped after it forked the wrapper and before it published
  // the state that names it.
  if (mode === "starter-stopped-before-naming") {
    const marker = JSON.stringify(path.join(directory, "starter-stopped"))
    const stopped = patched.replace(
      "new={{ macos_update_state | quote }}.$$",
      () =>
        `if ! test -e ${marker}; then touch ${marker}; kill -9 $$; fi; new={{ macos_update_state | quote }}.$$`,
    )
    if (stopped === patched)
      throw new Error("the start task's publication step was not found")
    patched = stopped
  }
  // The first run's start shell outlives its deploy: that run ends at the start task, and the shell
  // publishes the state only once the next run has read it, by the deployed lines. That read then
  // waits until the install it did not see has recorded its exit status before the run goes on.
  if (mode === "start-shell-outlives-its-deploy") {
    const outlived = JSON.stringify(path.join(directory, "outlived"))
    const read = JSON.stringify(path.join(directory, "state-read"))
    const publication =
      /^( +)new=\{\{ macos_update_state \| quote \}\}\.\$\$\n[\s\S]*?exit "\$published"\n/m
    const found = patched.match(publication)
    if (!found) throw new Error("the start task's publication was not found")
    const [lines, indent] = found
    patched = patched.replace(
      publication,
      () =>
        `${indent}if ! test -e ${outlived}; then touch ${outlived}; (n=0; until test -e ${read} || test "$n" -ge 300; do n=$((n + 1)); sleep 0.1; done\n${lines}${indent}) </dev/null >/dev/null 2>&1 & exit 1; fi\n${lines}`,
    )
    const readEnd = "      cat {{ macos_update_state | quote }}\n    fi\n"
    if (!patched.includes(readEnd))
      throw new Error("the end of the state read was not found")
    patched = patched.replace(
      readEnd,
      () =>
        `${readEnd}    if test -e ${outlived} && ! test -e ${read}; then touch ${read}; k=0; until grep -q '^rc=' {{ macos_update_state | quote }} 2>/dev/null || test "$k" -ge 100; do k=$((k + 1)); sleep 0.1; done; fi\n`,
    )
  }
  if (patched.includes("ansible.builtin.reboot"))
    throw new Error("the restart task was not replaced")
  writeFileSync(updateTasks, patched)
  writeFileSync(
    path.join(copy, "play.yml"),
    readFileSync(play, "utf8").replace(
      /\.\.\/\.\.\/\.\.\/src\/deployment\//g,
      "",
    ),
  )
  const vars = path.join(directory, "vars.json")
  writeFileSync(
    vars,
    JSON.stringify({
      admin_username: "andrew",
      // The play must work without a password when nothing is pending, so that case omits it.
      ...([
        "nothing-pending",
        "interrupted-after-install",
        "finished-earlier",
        "state-unreadable",
        "resume-running",
        "resume-beside-another-installer",
      ].includes(mode)
        ? {}
        : { admin_password: canary }),
      macos_update_state: `${directory}/update.state`,
      macos_restart_command: `echo 2000 > ${directory}/boot`,
      macos_post_reboot_delay: 0,
      // A boot time that cannot be read (the probe fails) or reads empty.
      macos_boot_probe:
        mode === "boot-probe-fails"
          ? "false"
          : mode === "boot-probe-empty"
            ? "true"
            : `cat ${directory}/boot`,
      macos_poll_delay: 1,
      stand_in_path: `${bin}:${process.env.PATH}`,
    }),
    { mode: 0o600 },
  )
  return { bin, copy, vars }
}

/** The name and arguments the deploy's installer wrapper runs under (vars/main.yml, tasks/macos-update.yml). */
const wrapperName = "mac-mini-softwareupdate-wrapper"

// updateOnce runs the play synchronously, so it waits with a blocking sleep between looks.
const waitUntil = (done: () => boolean, what: string) => {
  for (let tries = 0; tries < 200; tries++) {
    if (done()) return
    spawnSync("sleep", ["0.1"])
  }
  throw new Error(`${what} did not happen within 20 seconds`)
}

const startOtherInstaller = (directory: string) => {
  // Started from a shell that exits at once, so the system reaps it once it is killed. This test's
  // own process would not reap it while stopInstaller waits for its end, because that wait blocks.
  // Its 120 seconds outlast a run's 90-second deadline.
  const started = spawnSync(
    "sh",
    [
      "-c",
      '"$1" 120 </dev/null >/dev/null 2>&1 & echo $!',
      "other",
      path.join(directory, "other", "softwareupdate"),
    ],
    { encoding: "utf8" },
  )
  const other = Number(started.stdout.trim())
  if (started.status !== 0 || !(other > 0))
    throw new Error(`the other installer did not start: ${started.stderr}`)
  writeFileSync(path.join(directory, "other.pid"), `${other}\n`)
  waitUntil(
    () =>
      spawnSync("ps", ["-p", String(other), "-o", "comm="], {
        encoding: "utf8",
      })
        .stdout.trim()
        .endsWith("softwareupdate"),
    "the other installer's start under softwareupdate's name",
  )
  return other
}

const withOtherInstaller = (
  look: (directory: string, installer: number) => void,
) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-mini-update-"))
  try {
    stub(directory, "installs")
    look(directory, startOtherInstaller(directory))
  } finally {
    stopInstaller(directory)
    rmSync(directory, { recursive: true, force: true })
  }
}

/** The deployed task's look (tasks/macos-update.yml), from the test that owns the folder. */
const lookForInstallers = (directory: string, first = "") => {
  const bin = path.join(directory, "bin")
  return spawnSync(path.join(bin, "pgrep"), ["-x", "softwareupdate"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${first}${process.env.PATH}` },
  })
}

const updateOnce = (
  mode: Mode,
  {
    interruptAfterMs,
    runs = 1,
  }: { interruptAfterMs?: number; runs?: number } = {},
) => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-mini-update-"))
  let earlierInstaller: ChildProcess | undefined
  try {
    const { bin, copy, vars } = prepare(directory, mode)
    const state = path.join(directory, "update.state")
    // An earlier run stopped after its installer ended (boot 1000, exit status 0), after it failed
    // (exit status 1), or the Mac has restarted since (the state names boot 900).
    if (
      mode === "interrupted-after-install" ||
      mode === "resume-beside-another-installer"
    )
      writeFileSync(state, "boot=1000\nrc=0\n")
    if (mode === "failed-earlier") writeFileSync(state, "boot=1000\nrc=1\n")
    if (mode === "finished-earlier") writeFileSync(state, "boot=900\nrc=0\n")
    // This boot's install succeeded and needs its restart, and the boot time cannot be read now.
    if (mode === "boot-probe-fails" || mode === "boot-probe-empty")
      writeFileSync(state, "boot=1000\nrc=0\n")
    if (
      mode === "resume-beside-another-installer" ||
      mode === "another-installer-before-start"
    ) {
      startOtherInstaller(directory)
    }
    // An earlier run stopped while its installer ran: the listing still shows the update and the
    // state names this boot and the wrapper, with no exit status. That installer, under
    // softwareupdate's name, ends four seconds later and its wrapper, under the deploy's wrapper
    // name and arguments, writes the update away and appends rc=0, as the deploy's does.
    if (mode === "resume-running") {
      writeFileSync(state, "boot=1000\n")
      earlierInstaller = spawn(
        "sh",
        [
          "-c",
          `${JSON.stringify(path.join(directory, "other", "softwareupdate"))} 4; printf 'Software Update Tool\\n\\nFinding available software\\nNo new software available.\\n' > ${directory}/pending.txt; echo rc=0 >> "$1"`,
          wrapperName,
          state,
        ],
        { detached: true, stdio: "ignore" },
      )
      writeFileSync(state, `boot=1000\npid=${earlierInstaller.pid}\n`)
    }
    // An earlier run left a state of this boot that names no wrapper; or its wrapper was lost before
    // it recorded an exit status, and no process has its pid; or another program now has the lost
    // wrapper's pid (this test's own process). Nobody will write an exit status.
    if (mode === "state-names-no-wrapper") writeFileSync(state, "boot=1000\n")
    if (mode === "wrapper-gone") {
      const gone = spawnSync("/usr/bin/true").pid
      writeFileSync(state, `boot=1000\npid=${gone}\n`)
    }
    if (mode === "wrapper-pid-reused")
      writeFileSync(state, `boot=1000\npid=${process.pid}\n`)
    // An earlier run's wrapper is gone without an exit status, and the installer it started still
    // runs under softwareupdate's name. When that installer ends it writes the update away.
    const orphanPid = path.join(directory, "other.pid")
    const pendingFile = path.join(directory, "pending.txt")
    if (mode.startsWith("orphan-ends-after-")) {
      const gone = spawnSync("/usr/bin/true").pid
      writeFileSync(state, `boot=1000\npid=${gone}\n`)
      earlierInstaller = spawn(
        "sh",
        [
          "-c",
          `"$1" 60 & echo $! > "$2"; wait; printf 'Software Update Tool\\n\\nFinding available software\\nNo new software available.\\n' > "$3"`,
          "orphan",
          path.join(directory, "other", "softwareupdate"),
          orphanPid,
          pendingFile,
        ],
        { detached: true, stdio: "ignore" },
      )
      waitUntil(
        () => existsSync(orphanPid) && statSync(orphanPid).size > 0,
        "the orphaned installer's start",
      )
    }
    // A state that exists and cannot be read as a file: the run must stop, not read "no install".
    if (mode === "state-unreadable") mkdirSync(state)
    // A wait the play cannot end would block the test, so every run has a deadline.
    const play = () =>
      spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          `@${vars}`,
          path.join(copy, "play.yml"),
        ],
        {
          encoding: "utf8",
          timeout: interruptAfterMs ?? 90_000,
          killSignal: "SIGINT",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            ANSIBLE_NOCOLOR: "1",
            ANSIBLE_LOCAL_TEMP: path.join(directory, "local-tmp"),
            ANSIBLE_REMOTE_TEMP: path.join(directory, "remote-tmp"),
          },
        },
      )
    const earlier: Array<{
      status: number | null
      output: string
      boot: string
    }> = []
    let run = play()
    for (let next = 1; next < runs; next++) {
      earlier.push({
        status: run.status,
        output: `${run.stdout}${run.stderr}`,
        boot: readFileSync(path.join(directory, "boot"), "utf8").trim(),
      })
      // The orphaned installer ends between the runs, unless a listing of the first run ended it.
      if (mode.startsWith("orphan-ends-after-")) {
        if (readFileSync(pendingFile, "utf8").includes("Label:"))
          process.kill(
            Number(readFileSync(orphanPid, "utf8").trim()),
            "SIGTERM",
          )
        waitUntil(
          () => readFileSync(pendingFile, "utf8").includes("No new software"),
          "the orphaned installer's end",
        )
      }
      run = play()
    }
    // A wrapper whose start shell never named it gives up within ten seconds; an install it ran
    // would be counted below.
    if (
      mode === "starter-stopped-before-naming" ||
      mode === "start-shell-outlives-its-deploy"
    )
      waitUntil(
        () =>
          spawnSync("pgrep", ["-f", `${wrapperName} ${state}`]).status === 1,
        "the end of every wrapper",
      )
    // Where the canary may be found: what the installer received as its stdin is the one allowed place.
    const argv = existsSync(path.join(directory, "argv.txt"))
      ? readFileSync(path.join(directory, "argv.txt"), "utf8")
      : ""
    const stdin = existsSync(path.join(directory, "stdin.txt"))
      ? readFileSync(path.join(directory, "stdin.txt"), "utf8")
      : ""
    const everythingElse = filesUnder(directory)
      .filter((file) => file !== vars && path.basename(file) !== "stdin.txt")
      .map(textOf)
      .join("\n")
    const leaked = [
      run.stdout,
      run.stderr,
      argv,
      everythingElse,
      ...earlier.map((one) => one.output),
    ].some((text) => (text ?? "").includes(canary))
    const interrupted =
      (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    return {
      earlier,
      status: run.status,
      interrupted,
      output: `${run.stdout}${run.stderr}`,
      argv,
      stdin,
      leaked,
      boot: readFileSync(path.join(directory, "boot"), "utf8").trim(),
      stateLeft: existsSync(state),
      stateText:
        existsSync(state) && statSync(state).isFile()
          ? readFileSync(state, "utf8")
          : null,
      installs: existsSync(path.join(directory, "installs.log"))
        ? readFileSync(path.join(directory, "installs.log"), "utf8")
            .trim()
            .split("\n").length
        : 0,
    }
  } finally {
    if (earlierInstaller?.pid) {
      try {
        process.kill(-earlierInstaller.pid, "SIGKILL")
      } catch {
        // already gone
      }
    }
    stopInstaller(directory)
    // An interrupted ansible-playbook can still be writing its async result when the directory goes.
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    })
  }
}

jest.setTimeout(120_000)

// These tests need no Ansible. Their block has the name of the marked one below, so that a run of one test by its
// name still finds it.
describe("the macOS update task and the admin password", () => {
  // Intent: two runs of this suite on one computer both pass: an installer belongs to the test whose folder its
  // command line names.
  it("finds its own installer alone while a test run beside it has one too", () => {
    withOtherInstaller((directory, installer) =>
      withOtherInstaller(() => {
        const { status, stdout } = lookForInstallers(directory)
        expect({ status, stdout }).toEqual({
          status: 0,
          stdout: `${installer}\n`,
        })
      }),
    )
  })

  // Intent: the review finding that a look that failed read as "none runs", which would let a test
  // pass while its own installer runs. macOS's ps can also fail with status 0 and no rows.
  it.each([1, 0])(
    "reports a failure, not an absence, when ps lists nothing and exits %i",
    (exit) => {
      withOtherInstaller((directory) => {
        const failing = path.join(directory, "failing")
        mkdirSync(failing)
        writeFileSync(path.join(failing, "ps"), `#!/bin/sh\nexit ${exit}\n`, {
          mode: 0o755,
        })
        const { status, stdout } = lookForInstallers(directory, `${failing}:`)
        expect({ status, stdout }).toEqual({ status: 3, stdout: "" })
      })
    },
  )
})

// Intent: the captain's "I never see the password": it is a secret held by the app and reaches the
// installer only as its input.
const suite = needsAnsible(describe)
suite("the macOS update task and the admin password", () => {
  it("installs a pending update, waits for the new boot, and leaves the password only in the installer's input", () => {
    const result = updateOnce("installs")
    expect({
      status: result.status,
      why: result.status === 0 ? "" : result.output,
      boot: result.boot,
      stdin: result.stdin.trim() === canary,
      leaked: result.leaked,
    }).toEqual({
      status: 0,
      why: "",
      boot: "2000",
      stdin: true,
      leaked: false,
    })
    expect(result.argv).toContain("macOS Tahoe 27.4-27E100")
    expect(result.argv).not.toContain("--restart")
  })

  it("fails without leaking the password when the installer refuses it", () => {
    const result = updateOnce("install-fails")
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("did not finish the install")
    expect(result.output).not.toContain("authentication was refused")
    expect(result.leaked).toBe(false)
  })

  it("leaks nothing when the run is interrupted during the install", () => {
    const result = updateOnce("install-hangs", { interruptAfterMs: 15_000 })
    // The installer had the password on its input when the run was interrupted.
    expect({
      interrupted: result.interrupted,
      installerGotPassword: result.stdin.trim() === canary,
    }).toEqual({
      interrupted: true,
      installerGotPassword: true,
    })
    expect(result.leaked).toBe(false)
  })

  it("stops when the update list cannot be read, rather than reading it as no update", () => {
    const result = updateOnce("listing-fails")
    expect(result.status).not.toBe(0)
    expect(result.argv).toBe("")
  })

  it("installs nothing and needs no password when no update is pending", () => {
    const result = updateOnce("nothing-pending")
    expect({ status: result.status, argv: result.argv }).toEqual({
      status: 0,
      argv: "",
    })
  })

  // Intent: an interrupted deploy is safe to run again (the approved unattended setup).
  it("finishes an install an interrupted run left outstanding: restarts without the password", () => {
    const result = updateOnce("interrupted-after-install")
    expect({
      status: result.status,
      boot: result.boot,
      argv: result.argv,
      stateLeft: result.stateLeft,
    }).toEqual({
      status: 0,
      boot: "2000",
      argv: "",
      stateLeft: false,
    })
  })

  it("waits through the moment between the installer's end and its recorded exit status", () => {
    const result = updateOnce("rc-written-late")
    expect({
      status: result.status,
      boot: result.boot,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({ status: 0, boot: "2000", why: "" })
  })

  // Intent: an update outstanding from an earlier run is never forgotten because its state could not be read.
  it("stops when the install state of an earlier run cannot be read", () => {
    const result = updateOnce("state-unreadable")
    expect(result.status).not.toBe(0)
    expect(result.boot).toBe("1000")
  })

  // Intent: the Mac mini's rule that an interrupted update finishes from its state without the password.
  it("waits for an install an earlier run left running, with no password and no second installer", () => {
    const result = updateOnce("resume-running")
    expect({
      status: result.status,
      boot: result.boot,
      argv: result.argv,
      stateLeft: result.stateLeft,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({ status: 0, boot: "2000", argv: "", stateLeft: false, why: "" })
  })

  // Intent: an interrupted deploy is safe to run again: a failed install is started again.
  it("starts a failed install of this boot again", () => {
    const result = updateOnce("failed-earlier")
    expect({
      status: result.status,
      installed: result.argv.includes("macOS Tahoe 27.4-27E100"),
      boot: result.boot,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({
      status: 0,
      installed: true,
      boot: "2000",
      stateLeft: false,
      leaked: false,
      why: "",
    })
  })

  // Intent: the deploy never starts its installer beside a softwareupdate it did not start.
  it("does not start the install while another installer runs", () => {
    const result = updateOnce("another-installer-before-start")
    expect({
      status: result.status === 0,
      refused: result.output.includes(
        "A softwareupdate that this deploy did not start is running",
      ),
      argv: result.argv,
      boot: result.boot,
      stateLeft: result.stateLeft,
    }).toEqual({
      status: false,
      refused: true,
      argv: "",
      boot: "1000",
      stateLeft: false,
    })
  })

  // Intent: two runs of this suite on one computer both pass, although the deployed task finds any
  // softwareupdate and each run starts stand-ins of that name.
  it("does not see the installer of a test run beside it", () => {
    withOtherInstaller((_, installer) => {
      const result = updateOnce("installs")
      expect({
        status: result.status,
        boot: result.boot,
        installerBesideRuns: !isGone(installer),
        why: result.status === 0 ? "" : result.output,
      }).toEqual({
        status: 0,
        boot: "2000",
        installerBesideRuns: true,
        why: "",
      })
    })
  })

  // Intent: the deploy never restarts the Mac under a softwareupdate it did not start; the state keeps
  // the restart for the next deploy.
  it("does not restart while another installer runs, after finishing an earlier run's install", () => {
    const result = updateOnce("resume-beside-another-installer")
    expect({
      status: result.status === 0,
      refused: result.output.includes(
        "A softwareupdate that this deploy did not start is running",
      ),
      boot: result.boot,
      stateLeft: result.stateLeft,
    }).toEqual({ status: false, refused: true, boot: "1000", stateLeft: true })
  })

  it("does not restart while an installer that started during its own install runs", () => {
    const result = updateOnce("another-installer-during-install")
    expect({
      status: result.status === 0,
      installed: result.argv.includes("macOS Tahoe 27.4-27E100"),
      refused: result.output.includes(
        "A softwareupdate that this deploy did not start is running",
      ),
      boot: result.boot,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
    }).toEqual({
      status: false,
      installed: true,
      refused: true,
      boot: "1000",
      stateLeft: true,
      leaked: false,
    })
  })

  // Intent: the review finding that an install nobody can finish must not hold every later deploy of
  // the boot: a state that names no wrapper, whose wrapper is gone, or whose pid another program now
  // has, is not waited for; with no installer running, the listing decides again and the pending
  // update is installed.
  it.each([
    "state-names-no-wrapper",
    "wrapper-gone",
    "wrapper-pid-reused",
  ] as const)(
    "installs again after an earlier run left an install nobody can finish (%s)",
    (mode) => {
      const result = updateOnce(mode)
      expect({
        status: result.status,
        installed: result.argv.includes("macOS Tahoe 27.4-27E100"),
        boot: result.boot,
        stateLeft: result.stateLeft,
        leaked: result.leaked,
        why: result.status === 0 ? "" : result.output,
      }).toEqual({
        status: 0,
        installed: true,
        boot: "2000",
        stateLeft: false,
        leaked: false,
        why: "",
      })
    },
  )

  // Intent: the same finding: a wrapper lost during the install ends the wait with an unknown
  // result, which is never read as a success, so the Mac is not restarted; the next deploy
  // installs again and restarts after that install's own exit status 0.
  it("stops without a restart when the wrapper is lost during the install, and the next deploy installs again", () => {
    const result = updateOnce("wrapper-lost-during-install", { runs: 2 })
    expect({
      first: result.earlier.map((run) => ({
        failed: run.status !== 0,
        unknown: run.output.includes("so the result is unknown"),
        boot: run.boot,
      })),
      status: result.status,
      boot: result.boot,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({
      first: [{ failed: true, unknown: true, boot: "1000" }],
      status: 0,
      boot: "2000",
      stateLeft: false,
      leaked: false,
      why: "",
    })
  })

  // Intent: the review finding that the start task could return before its wrapper named itself,
  // so the first wait read a live install as lost: the state names the wrapper before the start
  // task returns, however late the wrapper starts.
  it("waits for an install whose wrapper starts late", () => {
    const result = updateOnce("wrapper-starts-late")
    expect({
      status: result.status,
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({
      status: 0,
      boot: "2000",
      installs: 1,
      stateLeft: false,
      leaked: false,
      why: "",
    })
  })

  // Intent: the same finding: a retry must not start a second install beside one that is starting.
  // A start task stopped after it forked its wrapper and before it named it leaves no state, and
  // that wrapper never installs, so the next deploy's install is the only one.
  it("installs once when a start task stopped before naming its wrapper", () => {
    const result = updateOnce("starter-stopped-before-naming", { runs: 2 })
    expect({
      first: result.earlier.map((run) => ({
        failed: run.status !== 0,
        boot: run.boot,
      })),
      status: result.status,
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({
      first: [{ failed: true, boot: "1000" }],
      status: 0,
      boot: "2000",
      installs: 1,
      stateLeft: false,
      leaked: false,
      why: "",
    })
  })

  // Intent: the review finding that a retry read an empty listing as the end of an install of
  // unknown result: that install may have succeeded and still need its restart, so the deploy stops
  // with that diagnosis, keeps the state and installs nothing more.
  it("stops, keeping the state, when the update is gone after an install whose result is unknown", () => {
    const result = updateOnce("update-gone-before-rc", { runs: 2 })
    expect({
      first: result.earlier.map((run) => ({
        failed: run.status !== 0,
        unknown: run.output.includes("so the result is unknown"),
        boot: run.boot,
      })),
      succeeded: result.status === 0,
      restartNamed: result.output.includes("may still need its restart"),
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
    }).toEqual({
      first: [{ failed: true, unknown: true, boot: "1000" }],
      succeeded: false,
      restartNamed: true,
      boot: "1000",
      installs: 1,
      stateLeft: true,
      leaked: false,
    })
  })

  // Intent: the same finding: an installer that an install of unknown result left running may clear
  // the listing after the deploy read it, so the deploy reads the listing again once none runs, and
  // then stops for the restart that install may need.
  it("reads the listing again once an installer an earlier install left running has ended", () => {
    const result = updateOnce("orphan-ends-after-first-listing")
    expect({
      succeeded: result.status === 0,
      restartNamed: result.output.includes("may still need its restart"),
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
    }).toEqual({
      succeeded: false,
      restartNamed: true,
      boot: "1000",
      installs: 0,
      stateLeft: true,
    })
  })

  // Intent: the same finding: while such an installer still runs, the deploy goes no further than
  // its look, so the installer cannot clear the listing between its read and the start; once it has
  // ended, the deploy stops for the restart.
  it("goes no further while an installer an earlier install left running still runs", () => {
    const result = updateOnce("orphan-ends-after-second-listing", { runs: 2 })
    expect({
      first: result.earlier.map((run) => ({
        failed: run.status !== 0,
        refused: run.output.includes(
          "ended without recording its result, and a softwareupdate is running",
        ),
        boot: run.boot,
      })),
      succeeded: result.status === 0,
      restartNamed: result.output.includes("may still need its restart"),
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
    }).toEqual({
      first: [{ failed: true, refused: true, boot: "1000" }],
      succeeded: false,
      restartNamed: true,
      boot: "1000",
      installs: 0,
      stateLeft: true,
    })
  })

  // Intent: the review finding that a failed boot probe read as an empty boot let the deploy drop
  // the record of an install that needs its restart: the deploy stops, names the boot time, and
  // leaves the state as it was.
  it.each(["boot-probe-fails", "boot-probe-empty"] as const)(
    "stops without changing the install state when the boot time cannot be read (%s)",
    (mode) => {
      const result = updateOnce(mode)
      expect({
        failed: result.status !== 0,
        bootNamed: result.output.includes("The Mac's boot time"),
        stateText: result.stateText,
        boot: result.boot,
        installs: result.installs,
      }).toEqual({
        failed: true,
        bootNamed: true,
        stateText: "boot=1000\nrc=0\n",
        boot: "1000",
        installs: 0,
      })
    },
  )

  // Intent: the written spec's finding at the order that read the state before the listing: a start
  // shell that outlives its deploy may name its wrapper after the next deploy read the state, and
  // that install may end before the listing is read. The next deploy must not end in success
  // without the restart; the one after it restarts the Mac.
  it("restarts after an install that a stopped deploy's start shell named after the next deploy read the state", () => {
    const result = updateOnce("start-shell-outlives-its-deploy", { runs: 3 })
    expect({
      earlier: result.earlier.map((run) => ({
        failed: run.status !== 0,
        boot: run.boot,
      })),
      status: result.status,
      boot: result.boot,
      installs: result.installs,
      stateLeft: result.stateLeft,
      leaked: result.leaked,
      why: result.status === 0 ? "" : result.output,
    }).toEqual({
      earlier: [
        { failed: true, boot: "1000" },
        { failed: true, boot: "1000" },
      ],
      status: 0,
      boot: "2000",
      installs: 1,
      stateLeft: false,
      leaked: false,
      why: "",
    })
  })

  it("does not restart for an install state of an earlier boot", () => {
    const result = updateOnce("finished-earlier")
    expect({
      status: result.status,
      boot: result.boot,
      stateLeft: result.stateLeft,
    }).toEqual({
      status: 0,
      boot: "1000",
      stateLeft: false,
    })
  })

  it("does not read an unreadable listing after the restart as an applied update", () => {
    const result = updateOnce("after-install-unreadable")
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("cannot be read")
  })
})

// Intent: the password reaches the installer only as input over the SSH transport the deploy uses
// (pipelined stdin), and nothing holds it while the installer runs: not its arguments, not any process
// listing, not a temporary file of the Mac. A real sshd and Ansible's ssh connection, a stand-in installer.
const sshd = "/usr/sbin/sshd"
const hasSshd =
  spawnSync(sshd, ["-V"]).error === undefined &&
  spawnSync("ssh-keygen", ["-?"]).error === undefined

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const holdingTheInstaller = async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mac-mini-update-ssh-"))
  const children: ChildProcess[] = []
  try {
    const { bin, copy, vars } = prepare(directory, "install-hangs")
    const key = path.join(directory, "operator")
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key])
    writeFileSync(path.join(directory, "auth"), readFileSync(`${key}.pub`))
    const hostKey = path.join(directory, "host")
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", hostKey])
    const port = await holdPort()
    const config = path.join(directory, "sshd_config")
    writeFileSync(
      config,
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${hostKey}`,
        `AuthorizedKeysFile ${path.join(directory, "auth")}`,
        "PasswordAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `PidFile ${path.join(directory, "pid")}`,
        "",
      ].join("\n"),
    )
    children.push(spawn(sshd, ["-D", "-e", "-f", config], { stdio: "ignore" }))
    for (let tries = 0; tries < 100; tries++) {
      const open = await new Promise<boolean>((resolve) => {
        const probe = net.connect(port, "127.0.0.1")
        probe.on("connect", () => (probe.destroy(), resolve(true)))
        probe.on("error", () => resolve(false))
      })
      if (open) break
      await wait(50)
    }
    // Without ControlPath=none, Ansible keeps its connection for 60 seconds under a name without the
    // port, so the next run of this test would log in through this run's sshd instead of its own.
    const ansible = spawn(
      "ansible-playbook",
      [
        "--connection",
        "ssh",
        "--inventory",
        "127.0.0.1,",
        "--user",
        userInfo().username,
        "--private-key",
        key,
        "--ssh-common-args",
        `-o Port=${port} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o ControlPath=none`,
        "--extra-vars",
        `@${vars}`,
        path.join(copy, "play.yml"),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCAL_TEMP: path.join(directory, "local-tmp"),
          ANSIBLE_REMOTE_TEMP: path.join(directory, "remote-tmp"),
        },
      },
    )
    children.push(ansible)
    let output = ""
    ansible.stdout?.on("data", (chunk) => (output += String(chunk)))
    ansible.stderr?.on("data", (chunk) => (output += String(chunk)))
    // The stand-in's shell creates stdin.txt before cat has written what it read, so an empty file
    // is not yet the installer's input.
    const stdinFile = path.join(directory, "stdin.txt")
    const written = () => existsSync(stdinFile) && statSync(stdinFile).size > 0
    for (let tries = 0; tries < 250 && !written(); tries++) await wait(100)
    // The installer now holds the password on its input and sleeps; this is the moment to look.
    const installerGotPassword =
      existsSync(stdinFile) && readFileSync(stdinFile, "utf8").trim() === canary
    const processes = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" })
    const files = filesUnder(directory)
      .filter((file) => file !== vars && path.basename(file) !== "stdin.txt")
      .map(textOf)
      .join("\n")
    const argv = existsSync(path.join(directory, "argv.txt"))
      ? readFileSync(path.join(directory, "argv.txt"), "utf8")
      : ""
    const heldWhileRunning = [processes, files, argv, output].some((text) =>
      text.includes(canary),
    )
    return { installerGotPassword, heldWhileRunning, ansibleOutput: output }
  } finally {
    children.forEach((child) => child.kill("SIGINT"))
    stopInstaller(directory)
    await wait(500)
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

;(hasSshd ? needsAnsible(it) : it.skip)(
  "keeps the password out of every process, argument and temporary file while the installer runs over ssh",
  async () => {
    const seen = await holdingTheInstaller()
    expect({
      installerGotPassword: seen.installerGotPassword,
      heldWhileRunning: seen.heldWhileRunning,
    }).toEqual({
      installerGotPassword: true,
      heldWhileRunning: false,
    })
  },
  60_000,
)
