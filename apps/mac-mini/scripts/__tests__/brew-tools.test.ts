import { spawnSync } from "node:child_process"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the deploy installs the CI tools on a Mac whose Homebrew refuses formulae from a tap it was
// not told to trust (the real run stopped at "Refusing to load formula hashicorp/tap/packer from
// untrusted tap"), and a second deploy changes nothing. The real Homebrew tasks run against a
// stand-in brew that enforces that refusal; only Homebrew itself is a stand-in.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "brew-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const brewStandIn = (state: string) => `#!/bin/bash
S=${JSON.stringify(state)}
echo "$*" >> "$S/calls"
case "$1" in
  tap) touch "$S/tapped" ;;
  trust) [ "$2 $3" = "--formula hashicorp/tap/packer" ] && [ -e "$S/tapped" ] && touch "$S/trusted" ;;
  bundle)
    case "$2" in
      check) [ -e "$S/installed" ] ;;
      install)
        if [ ! -e "$S/trusted" ]; then
          echo "Refusing to load formula hashicorp/tap/packer from untrusted tap hashicorp/tap." >&2
          exit 1
        fi
        touch "$S/installed" ;;
    esac ;;
esac
`

const withBrew = (
  use: (run: () => { rc: number; output: string; calls: string[] }) => void,
  dropTrust = false,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "brew-tools-test-"))
  try {
    const state = path.join(root, "state")
    mkdirSync(state)
    const home = path.join(root, "home")
    mkdirSync(home)
    const brew = path.join(root, "brew")
    writeFileSync(brew, brewStandIn(state), { mode: 0o755 })
    const copy = path.join(root, "deployment")
    cpSync(deployment, copy, { recursive: true, dereference: true })
    writeFileSync(path.join(copy, "play.yml"), readFileSync(play, "utf8"))
    const tasks = path.join(copy, "tasks", "brew-tools.yml")
    let text = readFileSync(tasks, "utf8").replace("poll: 30", "poll: 1")
    if (dropTrust)
      text = text.replace(
        /- name: Trust the Packer formula[\s\S]*?(?=- name: Install the tools)/,
        "",
      )
    writeFileSync(tasks, text)
    const vars = path.join(root, "vars.json")
    writeFileSync(
      vars,
      JSON.stringify({ admin_home: home, devtools_homebrew: brew }),
    )
    use(() => {
      const result = spawnSync(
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
      let calls: string[] = []
      try {
        calls = readFileSync(path.join(state, "calls"), "utf8")
          .trim()
          .split("\n")
      } catch {
        // No calls file means no stand-in ran: the expectations on calls below fail with that.
      }
      return {
        rc: result.status ?? -1,
        output: `${result.stdout}${result.stderr}`,
        calls,
      }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("Homebrew tools", () => {
  it("trusts the Packer formula before the bundle installs, and a second run changes nothing", () => {
    withBrew((run) => {
      const first = run()
      expect(first.rc).toBe(0)
      expect(
        first.calls.map((c) => c.split(" ").slice(0, 3).join(" ")),
      ).toEqual([
        "bundle check --file",
        "tap hashicorp/tap",
        "trust --formula hashicorp/tap/packer",
        "bundle install --file",
      ])
      const second = run()
      expect(second.rc).toBe(0)
      expect(second.output).toMatch(/changed=0/)
      expect(
        second.calls.slice(first.calls.length).map((c) => c.split(" ")[0]),
      ).toEqual(["bundle"])
    })
  })

  it("stops with Homebrew's refusal when the formula is not trusted", () => {
    withBrew((run) => {
      const result = run()
      expect(result.rc).not.toBe(0)
      expect(result.output).toContain("untrusted tap hashicorp/tap")
    }, true)
  })
})
