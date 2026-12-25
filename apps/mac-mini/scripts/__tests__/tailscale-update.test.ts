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

// Each stand-in logs its own name (the copy that ran as tailscaled.previous logs that name) and its arguments.
const standIn = {
  sudo: `#!/bin/bash
echo "sudo $*" >> "$STATE/calls"
`,
  brew: `#!/bin/bash
echo "brew $*" >> "$STATE/calls"
`,
  tailscale: `#!/bin/bash
echo "tailscale $*" >> "$STATE/calls"
if [ -f "$STATE/connected" ]; then echo '{"BackendState": "Running"}'; else echo '{"BackendState": "NoState"}'; fi
`,
  launchctl: `#!/bin/bash
echo "launchctl $*" >> "$STATE/calls"
case "$1" in print) exit 1 ;; esac
`,
  tailscaled: `#!/bin/bash
echo "$(basename "$0") $*" >> "$STATE/calls"
`,
}

const withUpdate = (
  connects: boolean,
  use: (run: () => { rc: number; output: string }, root: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "tailscale-update-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (connects) writeFileSync(path.join(state, "connected"), "")
    for (const [name, body] of Object.entries(standIn)) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    const extra = {
      admin_username: "andrew",
      devtools_homebrew: path.join(bin, "brew"),
      tailscale_binary: path.join(bin, "tailscale"),
      tailscaled_binary: path.join(bin, "tailscaled"),
      tailscale_state_dir: path.join(root, "kept"),
      tailscale_update_script: path.join(root, "update.sh"),
      tailscale_update_plist: path.join(root, "update.plist"),
      tailscale_update_log: path.join(root, "update.log"),
      tailscale_update_attempts: 2,
      tailscale_update_poll_seconds: 0,
      root_owner: spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim(),
      root_group: spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim(),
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
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            STATE: state,
            HOME: root,
            ANSIBLE_NOCOLOR: "1",
            ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
            ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
          },
        },
      )
      if (render.status !== 0)
        return {
          rc: render.status ?? -1,
          output: render.stdout + render.stderr,
        }
      const job = spawnSync(path.join(root, "update.sh"), [], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          STATE: state,
        },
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
    withUpdate(true, (run, root) => {
      const result = run()
      expect(result.rc).toBe(0)
      const calls = readFileSync(path.join(root, "state", "calls"), "utf8")
      expect(calls).toMatch(/^sudo -n -u andrew -H .* upgrade tailscale$/m)
      expect(calls).toMatch(/^tailscaled install-system-daemon$/m)
      expect(calls).not.toMatch(/tailscaled\.previous/)
      expect(existsSync(path.join(root, "kept", "tailscaled.previous"))).toBe(
        true,
      )
      expect(readFileSync(path.join(root, "update.plist"), "utf8")).toMatch(
        /<string>com\.mac-mini\.tailscale-update<\/string>/,
      )
    })
  })

  it("installs the copy kept before the update when the new copy does not connect", () => {
    withUpdate(false, (run, root) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(
        /installing the copy kept before the update/,
      )
      const calls = readFileSync(path.join(root, "state", "calls"), "utf8")
      expect(calls).toMatch(/^tailscaled\.previous install-system-daemon$/m)
    })
  })
})
