import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the approved plan (HOO-981, spec item 3): Tailscale has no update of its own in this build, so
// a daily root job updates it, and keeps the copy the Mac was using when the new daemon does not connect
// within the wait. The task renders the job's script and LaunchDaemon; the script runs against stand-ins
// for sudo, brew, tailscale and tailscaled. The wait is shortened for the test; the expected values are typed.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "tailscale-update-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

// Each copy of tailscaled is a script that carries its version in a VERSION line. A copy whose version
// is BAD does not connect; sudo runs its command as the caller, brew upgrade installs the copy in the
// test's "next" file, and install-system-daemon copies the running copy to the daemon's place.
const copyOf = (version: string) => `#!/bin/bash
# VERSION=${version}
if [ "$1" = install-system-daemon ]; then
  cp "$0" "$STATE/daemon-copy" && echo "install-system-daemon $(grep -o 'VERSION=[A-Z]*' "$0")" >> "$STATE/calls"
fi
`

const standIn = {
  sudo: `#!/bin/bash
echo "sudo $*" >> "$STATE/calls"
shift 4
exec "$@"
`,
  brew: `#!/bin/bash
echo "brew $*" >> "$STATE/calls"
cp "$STATE/next" "$BIN/tailscaled"
`,
  tailscale: `#!/bin/bash
echo "tailscale $*" >> "$STATE/calls"
if grep -q 'VERSION=BAD' "$STATE/daemon-copy" 2>/dev/null; then echo '{"BackendState": "NoState"}'; else echo '{"BackendState": "Running"}'; fi
`,
  launchctl: `#!/bin/bash
echo "launchctl $*" >> "$STATE/calls"
case "$1" in print) exit 1 ;; esac
`,
}

type Setup = { daemon: string; next: string }

const withUpdate = (
  setup: Setup,
  use: (run: () => { rc: number; output: string }, root: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "tailscale-update-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    // The copy Homebrew installed last, the copy the daemon runs, and the one the next upgrade installs.
    writeFileSync(path.join(bin, "tailscaled"), copyOf(setup.daemon), {
      mode: 0o755,
    })
    writeFileSync(path.join(state, "daemon-copy"), copyOf(setup.daemon), {
      mode: 0o755,
    })
    writeFileSync(path.join(state, "next"), copyOf(setup.next), { mode: 0o755 })
    for (const [name, body] of Object.entries(standIn)) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    // A folder the render has not made yet, as on a fresh Mac, so the folder task must make it.
    const script = path.join(root, "libexec", "update.sh")
    const extra = {
      admin_username: "andrew",
      devtools_homebrew: path.join(bin, "brew"),
      tailscale_binary: path.join(bin, "tailscale"),
      tailscaled_binary: path.join(bin, "tailscaled"),
      tailscale_daemon_copy: path.join(state, "daemon-copy"),
      tailscale_state_dir: path.join(root, "kept"),
      tailscale_update_script: script,
      tailscale_update_plist: path.join(root, "update.plist"),
      tailscale_update_log: path.join(root, "update.log"),
      tailscale_update_attempts: 2,
      tailscale_update_poll_seconds: 0,
      root_owner: spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim(),
      root_group: spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim(),
    }
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STATE: state,
      BIN: bin,
      HOME: root,
      ANSIBLE_NOCOLOR: "1",
      ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
      ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
    }
    use(() => {
      const render = spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          JSON.stringify(extra),
          path.join(copy, "play.yml"),
        ],
        { encoding: "utf8", env },
      )
      if (render.status !== 0)
        return {
          rc: render.status ?? -1,
          output: render.stdout + render.stderr,
        }
      const job = spawnSync(script, [], {
        encoding: "utf8",
        env,
      })
      return { rc: job.status ?? -1, output: `${job.stdout}${job.stderr}` }
    }, root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(180_000)
const suite = hasAnsible ? describe : describe.skip
suite("the daily Tailscale update", () => {
  it("keeps the new copy when it connects, and installs the job without a rollback", () => {
    withUpdate({ daemon: "OLD", next: "NEW" }, (run, root) => {
      const result = run()
      expect(result.rc).toBe(0)
      const state = path.join(root, "state")
      expect(readFileSync(path.join(state, "daemon-copy"), "utf8")).toMatch(
        /VERSION=NEW/,
      )
      expect(readFileSync(path.join(state, "calls"), "utf8")).toMatch(
        /^install-system-daemon VERSION=NEW$/m,
      )
      expect(
        readFileSync(path.join(root, "kept", "tailscaled.previous"), "utf8"),
      ).toMatch(/VERSION=OLD/)
      expect(readFileSync(path.join(root, "update.plist"), "utf8")).toMatch(
        /<string>com\.mac-mini\.tailscale-update<\/string>/,
      )
    })
  })

  it("installs the copy the daemon ran before the update when the new copy does not connect", () => {
    withUpdate({ daemon: "OLD", next: "BAD" }, (run, root) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(
        /installing the copy kept before the update/,
      )
      expect(
        readFileSync(path.join(root, "state", "daemon-copy"), "utf8"),
      ).toMatch(/VERSION=OLD/)
    })
  })

  // Intent: the review finding on HOO-984 (4ef4e6d): the copy kept before an update must be the one the
  // daemon runs, not Homebrew's copy, which an earlier failed update has already left at the bad version.
  it("keeps the copy the daemon runs, not Homebrew's, when a day's update fails again", () => {
    withUpdate({ daemon: "OLD", next: "BAD" }, (run, root) => {
      expect(run().rc).not.toBe(0)
      expect(run().rc).not.toBe(0)
      const state = path.join(root, "state")
      expect(
        readFileSync(path.join(root, "kept", "tailscaled.previous"), "utf8"),
      ).toMatch(/VERSION=OLD/)
      expect(readFileSync(path.join(state, "daemon-copy"), "utf8")).toMatch(
        /VERSION=OLD/,
      )
    })
  })

  it("installs nothing when Homebrew's copy is the one the daemon runs", () => {
    withUpdate({ daemon: "OLD", next: "OLD" }, (run, root) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(
        readFileSync(path.join(root, "state", "calls"), "utf8"),
      ).not.toMatch(/install-system-daemon/)
    })
  })
})
