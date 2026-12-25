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

// Intent: the approved plan (HOO-981, spec item 3 and item 7): Tailscale comes from Homebrew, runs as a
// root LaunchDaemon, and joins the tailnet as mac-mini. The auth key reaches tailscale up on standard
// input, never on its command line or in a file, and is read only while the Mac is not joined. A joined
// Mac needs no key, a second deploy joins nothing, and a Mac that is not joined without a key stops the
// deploy. The real task runs against stand-ins for brew, tailscale and tailscaled that keep their state
// in a temporary folder; the expected values are typed here.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "tailscale-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const KEY = "tskey-auth-TEST-0123456789abcdef"

const standIn = {
  brew: `#!/bin/bash
echo "brew $*" >> "$STATE/calls"
case "$1 $2" in
  "list --formula") [ -f "$STATE/formula" ] && echo "tailscale 1.90.0" ;;
  "install tailscale") touch "$STATE/formula" ;;
esac
`,
  tailscaled: `#!/bin/bash
echo "tailscaled $*" >> "$STATE/calls"
[ "$1" = "install-system-daemon" ] && touch "$STATE/daemon.plist"
`,
  tailscale: `#!/bin/bash
echo "tailscale $*" >> "$STATE/calls"
case "$1" in
  status) if [ -f "$STATE/joined" ]; then echo '{"BackendState": "Running"}'; else echo '{"BackendState": "NeedsLogin"}'; fi ;;
  up) if [ "$2" = "--help" ]; then
        [ -f "$STATE/no-file-key" ] || echo '  --auth-key string   node key; if it begins with "file:", the key is read from that file'
        exit 0
      fi
      cat > "$STATE/stdin" && touch "$STATE/joined" ;;
esac
`,
}

const withTailscale = (
  extra: Record<string, unknown>,
  joined: boolean,
  use: (run: () => { rc: number; output: string }, state: string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "tailscale-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    if (joined) writeFileSync(path.join(state, "joined"), "")
    for (const [name, body] of Object.entries(standIn)) {
      writeFileSync(path.join(bin, name), body)
      chmodSync(path.join(bin, name), 0o755)
    }
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    use(() => {
      const result = spawnSync(
        "ansible-playbook",
        [
          "--connection",
          "local",
          "--inventory",
          "localhost,",
          "--extra-vars",
          JSON.stringify({
            devtools_homebrew: path.join(bin, "brew"),
            tailscale_binary: path.join(bin, "tailscale"),
            tailscaled_binary: path.join(bin, "tailscaled"),
            tailscale_daemon_plist: path.join(state, "daemon.plist"),
            ...extra,
          }),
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
      return {
        rc: result.status ?? -1,
        output: `${result.stdout}${result.stderr}`,
      }
    }, state)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(180_000)
const suite = hasAnsible ? describe : describe.skip
suite("joining the Mac to the tailnet", () => {
  it("installs the formula and the root daemon, joins with the key on standard input, and joins nothing twice", () => {
    withTailscale({ tailscale_auth_key: KEY }, false, (run, state) => {
      const first = run()
      expect(first.rc).toBe(0)
      expect(readFileSync(path.join(state, "stdin"), "utf8")).toBe(KEY)
      expect(existsSync(path.join(state, "daemon.plist"))).toBe(true)
      const calls = readFileSync(path.join(state, "calls"), "utf8")
      expect(calls).toMatch(
        /^tailscale up --hostname=mac-mini --accept-routes=false --accept-dns=false --ssh=false --advertise-exit-node=false --auth-key=file:\/dev\/stdin$/m,
      )
      expect(calls).not.toContain(KEY)
      const second = run()
      expect(second.rc).toBe(0)
      expect(second.output).toMatch(/changed=0/)
      expect(
        readFileSync(path.join(state, "calls"), "utf8").match(
          /^tailscale up --hostname/gm,
        ),
      ).toHaveLength(1)
    })
  })

  it("needs no key once the Mac is joined", () => {
    withTailscale({}, true, (run, state) => {
      const result = run()
      expect(result.rc).toBe(0)
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(
        /^tailscale up/m,
      )
    })
  })

  // Intent: the captain's ask that a step not yet proven on the Mac, reading the one-use key from standard
  // input, is tried first by a harmless check, and the deploy stops before it reads the key when the check fails.
  it("stops before it reads the one-use key when tailscale up does not take a key from a file", () => {
    withTailscale({ tailscale_auth_key: KEY }, false, (run, state) => {
      writeFileSync(path.join(state, "no-file-key"), "")
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(/does not show that --auth-key takes file:/)
      expect(existsSync(path.join(state, "stdin"))).toBe(false)
      expect(existsSync(path.join(state, "joined"))).toBe(false)
    })
  })

  it("stops, before any join, when the Mac is not joined and no key was given", () => {
    withTailscale({}, false, (run, state) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toMatch(/was given no Tailscale key/)
      expect(existsSync(path.join(state, "stdin"))).toBe(false)
    })
  })
})
