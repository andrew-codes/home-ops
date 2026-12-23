import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: a second deploy changes nothing (the approved goal), including the step that hides the CI
// user from the login window. On the real Mac, dscl prints the attribute as
// "dsAttrTypeNative:IsHidden: 1", and the step reran on every deploy because it compared against
// "IsHidden: 1". The real tasks run against a stand-in dscl that prints what the Mac printed.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "hidden-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const dscl = (state: string) => `#!/bin/bash
S=${JSON.stringify(state)}
echo "$*" >> "$S/calls"
case "$2" in
  -read) if [ -e "$S/hidden" ]; then echo "dsAttrTypeNative:IsHidden: 1"; else echo "No such key: IsHidden" >&2; exit 56; fi ;;
  -create) touch "$S/hidden" ;;
esac
`
const argsOf = (call: string) => call.split(" ")[1]

const withDscl = (
  use: (run: () => { rc: number; output: string; calls: string[] }) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "hidden-user-test-"))
  try {
    const state = path.join(root, "state")
    const bin = path.join(root, "bin")
    mkdirSync(state)
    mkdirSync(bin)
    writeFileSync(path.join(bin, "dscl"), dscl(state))
    chmodSync(path.join(bin, "dscl"), 0o755)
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
          path.join(copy, "play.yml"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            HOME: root,
            ANSIBLE_NOCOLOR: "1",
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
      } catch {}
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
suite("hiding the CI user from the login window", () => {
  it("hides it once and leaves it alone on a second deploy", () => {
    withDscl((run) => {
      const first = run()
      expect(first.rc).toBe(0)
      expect(first.calls.map(argsOf)).toEqual(["-read", "-create"])
      const second = run()
      expect(second.rc).toBe(0)
      expect(second.output).toMatch(/changed=0/)
      expect(second.calls.slice(first.calls.length).map(argsOf)).toEqual([
        "-read",
      ])
    })
  })
})
