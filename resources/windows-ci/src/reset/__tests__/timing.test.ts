import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
  type State,
} from "../../test-support/proxmox"

// HOO-1144: "a timing read that covers one whole reset". timing_test.py holds the rule's cases on
// reset.py; the play is run here on a folder that stands for the node.

afterAll(cleanUp)

// Nx forces colour on its tasks, and Python 3.14 then colours unittest's "OK".
const env = { ...process.env, PYTHON_COLORS: "0" }

it("times only one whole reset of the running service", () => {
  const result = spawnSync(
    "python3",
    ["-B", path.join(__dirname, "timing_test.py")],
    { encoding: "utf8", env, timeout: 120_000 },
  )

  expect({ status: result.status, output: result.stderr }).toEqual({
    status: 0,
    output: expect.stringMatching(/Ran 3 tests[\s\S]*\nOK\n$/),
  })
}, 130_000)

const runs = (invocation: string): State => ({
  shown: `ActiveState=active\nInvocationID=${invocation}\n`,
})

const play = (state: Record<string, unknown>, system: State) => {
  const dir = temporaryDirectory()
  const stateDir = path.join(dir, "state")
  fs.mkdirSync(stateDir)
  fs.writeFileSync(path.join(stateDir, "released"), "")
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(state))
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ state_dir: stateDir }),
  )
  return runOnStandIn(path.join(__dirname, "..", "timing.yml"), system, {
    install_dir: path.join(__dirname, "..", "files"),
    config_dir: dir,
    timing_retries: 2,
    timing_delay: 0,
  })
}

const reset = {
  last_reset: {
    invocation: "0f1e",
    started: 1010,
    rolled_back: 1022,
    booted: 1100,
    handed: 1120,
    online: 1135,
  },
}

needsAnsible(describe)("timing.yml", () => {
  it("prints the seconds of each stage", () => {
    const result = play(reset, runs("0f1e"))

    expect(result.status).toBe(0)
    for (const line of [
      "rollback 12 s",
      "boot 78 s",
      "handover 20 s",
      "online 15 s",
      "total 125 s",
    ]) {
      expect(result.output).toContain(line)
    }
  }, 60_000)

  it("fails when the service has made no whole reset since it started", () => {
    const result = play(reset, runs("9a8b"))

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No whole reset was timed.")
    expect(result.output).not.toContain("total ")
  }, 60_000)
})
