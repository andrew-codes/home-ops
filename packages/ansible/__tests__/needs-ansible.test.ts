import { beforeAll, describe, expect, test } from "@jest/globals"
import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import sh from "shelljs"

// Intent: the goal of the change that added this check. A test that needs ansible-playbook "fails
// with a message naming the missing program, instead of skipping, unless the person running it sets
// one documented switch that says Ansible is not expected there".
const testing = join(__dirname, "..", "testing")
const switchName = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"
const message =
  /ansible-playbook is not on PATH.*HOME_OPS_TESTS_WITHOUT_ANSIBLE=1/s

type Outcome = "fails" | "is skipped" | "runs"
const cases: [string, boolean, string | undefined, Outcome][] = [
  ["missing, switch unset", false, undefined, "fails"],
  ["missing, switch empty", false, "", "fails"],
  ["missing, switch 0", false, "0", "fails"],
  ["missing, switch true", false, "true", "fails"],
  ["missing, switch 1", false, "1", "is skipped"],
  ["installed, switch unset", true, undefined, "runs"],
  ["installed, switch 1", true, "1", "runs"],
]

/** A folder that is the whole PATH: it holds nothing, or only an ansible-playbook. */
const pathWith = (installed: boolean): string => {
  const bin = mkdtempSync(join(tmpdir(), "bin-"))
  if (installed)
    writeFileSync(join(bin, "ansible-playbook"), "#!/bin/sh\n", { mode: 0o755 })
  return bin
}

describe("needs_ansible.py", () => {
  const python = realpathSync(sh.which("python3")!.toString())
  const suite = `
import unittest
from needs_ansible import needs_ansible

@needs_ansible
class Deploy(unittest.TestCase):
    def test_first(self): print("first ran")
    def test_second(self): print("second ran")

class Pure(unittest.TestCase):
    def test_pure(self): print("pure ran")
`

  test.each(cases)("%s", (_name, installed, value, outcome) => {
    const folder = mkdtempSync(join(tmpdir(), "needs-ansible-"))
    writeFileSync(join(folder, "test_play.py"), suite)
    const { [switchName]: _, ...env } = process.env
    const { status, stdout, stderr } = spawnSync(
      python,
      ["-B", "-m", "unittest", "-v", "test_play"],
      {
        cwd: folder,
        encoding: "utf8",
        env: {
          ...env,
          PATH: pathWith(installed),
          PYTHONPATH: testing,
          PYTHON_COLORS: "0",
          ...(value === undefined ? {} : { [switchName]: value }),
        },
      },
    )

    expect(stdout.match(/\w+ ran/g)?.sort()).toEqual(
      outcome === "runs"
        ? ["first ran", "pure ran", "second ran"]
        : ["pure ran"],
    )
    expect(status).toBe(outcome === "fails" ? 1 : 0)
    if (outcome === "fails") expect(stderr).toMatch(message)
    if (outcome === "is skipped") expect(stderr).toContain("OK (skipped=2)")
  })
})

describe("needs-ansible.ts", () => {
  type Assertion = {
    fullName: string
    status: string
    failureMessages: string[]
  }
  const results: Record<string, Assertion[]> = {}

  // One Jest run with a file for each case, because each start of Jest takes seconds.
  beforeAll(() => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "needs-ansible-")))
    const report = join(folder, "report.json")
    cases.forEach(([, installed, value], index) => {
      mkdirSync(join(folder, String(index)))
      writeFileSync(
        join(folder, String(index), "play.test.js"),
        `
process.env.PATH = ${JSON.stringify(pathWith(installed))}
delete process.env.${switchName}
${value === undefined ? "" : `process.env.${switchName} = ${JSON.stringify(value)}`}
const { needsAnsible } = require(${JSON.stringify(join(testing, "needs-ansible"))})
needsAnsible(describe)("play", () => {
  it("runs", () => {})
  it("runs again", () => {})
})
needsAnsible(it)("alone", () => {})
needsAnsible(test).each(["a.yml", "b.yml"])("each %s", () => {})
it("pure", () => {})
`,
      )
    })
    const done = spawnSync(
      process.execPath,
      [
        require.resolve("jest/bin/jest"),
        "--json",
        `--outputFile=${report}`,
        "--config",
        JSON.stringify({
          rootDir: folder,
          cacheDirectory: join(folder, "cache"),
          moduleFileExtensions: ["js", "ts"],
          transform: {
            "\\.ts$": [
              require.resolve("ts-jest"),
              { tsconfig: { types: [] }, diagnostics: false },
            ],
          },
        }),
      ],
      { cwd: folder, encoding: "utf8" },
    )
    if (done.error || done.stderr.includes("failed to run"))
      throw done.error ?? new Error(done.stderr)
    for (const { name, assertionResults } of JSON.parse(
      readFileSync(report, "utf8"),
    ).testResults) {
      const [caseName] = cases[Number(basename(join(name, "..")))]
      results[caseName] = assertionResults
    }
    rmSync(folder, { recursive: true, force: true })
  }, 120_000)

  test.each(cases)("%s", (name, _installed, _value, outcome) => {
    const found = results[name].map((r) => `${r.fullName}: ${r.status}`)
    const failed = results[name].filter((r) => r.status === "failed")

    expect(found).toEqual(
      {
        fails: [
          "play: failed",
          "alone: failed",
          "each a.yml: failed",
          "each b.yml: failed",
          "pure: passed",
        ],
        "is skipped": [
          "play runs: pending",
          "play runs again: pending",
          "alone: pending",
          "each a.yml: pending",
          "each b.yml: pending",
          "pure: passed",
        ],
        runs: [
          "play runs: passed",
          "play runs again: passed",
          "alone: passed",
          "each a.yml: passed",
          "each b.yml: passed",
          "pure: passed",
        ],
      }[outcome],
    )
    for (const { failureMessages } of failed)
      expect(failureMessages.join()).toMatch(message)
  })
})
