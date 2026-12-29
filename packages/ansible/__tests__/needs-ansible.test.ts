import { beforeAll, describe, expect, test } from "@jest/globals"
import { spawnSync } from "node:child_process"
import {
  existsSync,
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
//
// The rule, for every test that is marked: where the program is installed, the mark changes nothing, so the
// test runs unless something else skips it. Where the program is missing, the test is skipped if the switch
// is exactly 1, and otherwise fails with a message that names the program and the switch. The rule is checked
// for each case in `cases`, in Python, sh, bash and Jest. The gaming PC's nut-client.test.ps1 has a check of
// its own that these cases do not run.
const testing = join(__dirname, "..", "testing")
const switchName = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"
const message =
  /ansible-playbook is not on PATH.*HOME_OPS_TESTS_WITHOUT_ANSIBLE=1/s

type OnPath = "nothing" | "a folder" | "the program"
type Outcome = "fails" | "is skipped" | "runs"
const cases: [string, OnPath, string | undefined, Outcome][] = [
  ["missing, switch unset", "nothing", undefined, "fails"],
  ["missing, switch empty", "nothing", "", "fails"],
  ["missing, switch 0", "nothing", "0", "fails"],
  ["missing, switch true", "nothing", "true", "fails"],
  ["missing, switch 1", "nothing", "1", "is skipped"],
  ["only a folder of that name, switch unset", "a folder", undefined, "fails"],
  ["installed, switch unset", "the program", undefined, "runs"],
  ["installed, switch 1", "the program", "1", "runs"],
]

/** A folder that is the whole PATH: what it holds under the name ansible-playbook, and nothing else. */
const pathWith = (held: OnPath): string => {
  const bin = mkdtempSync(join(tmpdir(), "bin-"))
  const program = join(bin, "ansible-playbook")
  if (held === "a folder") mkdirSync(program)
  if (held === "the program")
    writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 })
  return bin
}

const environment = (held: OnPath, value: string | undefined) => {
  const { [switchName]: _, ...env } = process.env
  return {
    ...env,
    PATH: pathWith(held),
    ...(value === undefined ? {} : { [switchName]: value }),
  }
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

class Mixed(unittest.TestCase):
    @needs_ansible
    def test_play(self): print("play ran")
    def test_pure(self): print("pure ran")
`

  test.each(cases)("%s", (_name, held, value, outcome) => {
    const folder = mkdtempSync(join(tmpdir(), "needs-ansible-"))
    writeFileSync(join(folder, "test_play.py"), suite)
    const { status, stdout, stderr } = spawnSync(
      python,
      ["-B", "-m", "unittest", "-v", "test_play"],
      {
        cwd: folder,
        encoding: "utf8",
        env: {
          ...environment(held, value),
          PYTHONPATH: testing,
          PYTHON_COLORS: "0",
        },
      },
    )

    expect(stdout.match(/\w+ ran/g)?.sort()).toEqual(
      outcome === "runs"
        ? ["first ran", "play ran", "pure ran", "second ran"]
        : ["pure ran"],
    )
    expect(status).toBe(outcome === "fails" ? 1 : 0)
    if (outcome === "fails") {
      const problems = stderr.split("=".repeat(70)).slice(1)
      expect(problems.map((p) => p.match(/(ERROR|FAIL): (\w+)/)?.[2])).toEqual([
        "setUpClass",
        "test_play",
      ])
      for (const problem of problems) expect(problem).toMatch(message)
    }
    if (outcome === "is skipped") expect(stderr).toContain("OK (skipped=3)")
  })
})

describe.each(["sh", "bash"])("needs-ansible.sh in %s", (shell) => {
  const program = sh.which(shell)!.toString()

  test.each(cases)("%s", (_name, held, value, outcome) => {
    const { status, stdout, stderr } = spawnSync(
      program,
      ["-c", `. '${join(testing, "needs-ansible.sh")}'; echo ran`],
      { encoding: "utf8", env: environment(held, value) },
    )

    expect(status).toBe(outcome === "fails" ? 1 : 0)
    expect(stdout).toMatch(
      { fails: /^$/, "is skipped": /^skip - .*\n$/, runs: /^ran\n$/ }[outcome],
    )
    expect(stderr).toMatch(outcome === "fails" ? message : /^$/)
  })
})

describe("needs-ansible.ts", () => {
  type Assertion = {
    fullName: string
    status: string
    failureMessages: string[]
  }
  const results: Record<string, { tests: Assertion[]; ran: string[] }> = {}
  let focused: { status: number | null; results: Assertion[] }

  // Two Jest runs for all of these tests, because each start of Jest takes seconds.
  beforeAll(() => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "needs-ansible-")))
    const write = (
      name: string,
      held: OnPath,
      value: string | undefined,
      tests: string,
    ) => {
      mkdirSync(join(folder, name))
      writeFileSync(
        join(folder, name, "play.test.js"),
        `
process.env.PATH = ${JSON.stringify(pathWith(held))}
delete process.env.${switchName}
${value === undefined ? "" : `process.env.${switchName} = ${JSON.stringify(value)}`}
const { needsAnsible } = require(${JSON.stringify(join(testing, "needs-ansible"))})
const ran = (what) => () => require("fs").appendFileSync(__dirname + "/ran", what + "\\n")
${tests}
`,
      )
    }
    const jest = (...args: string[]) => {
      const report = join(folder, "report.json")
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
                {
                  tsconfig: { types: [], esModuleInterop: true },
                  diagnostics: false,
                },
              ],
            },
          }),
          ...args,
        ],
        // Jest 30 looks for Yarn's .pnp.cjs from the current folder up, and `folder` is outside the repository.
        { cwd: __dirname, encoding: "utf8" },
      )
      if (done.error || done.stderr.includes("failed to run"))
        throw done.error ?? new Error(done.stderr)
      const files: { name: string; assertionResults: Assertion[] }[] =
        JSON.parse(readFileSync(report, "utf8")).testResults
      return { status: done.status, files }
    }

    cases.forEach(([, held, value], index) =>
      write(
        String(index),
        held,
        value,
        `
needsAnsible(describe)("play", () => {
  beforeAll(ran("beforeAll"))
  beforeEach(ran("beforeEach"))
  afterEach(ran("afterEach"))
  afterAll(ran("afterAll"))
  it("runs", ran("runs"))
  it("runs again", ran("runs again"))
})
needsAnsible(describe).each(["a.yml", "b.yml"])("play %s", (name) => {
  it("runs " + name, () => {})
})
needsAnsible(it)("alone", () => {})
needsAnsible(test).each(["a.yml", "b.yml"])("each %s", () => {})
describe("no Ansible", () => {
  beforeAll(ran("own beforeAll"))
  it("pure", ran("pure"))
})
`,
      ),
    )
    write(
      "other-program",
      "the program",
      undefined,
      `needsAnsible(it, "ansible")("module", () => {})`,
    )
    for (const { name, assertionResults } of jest().files) {
      const file = basename(join(name, ".."))
      const ran = join(name, "..", "ran")
      results[cases[Number(file)]?.[0] ?? file] = {
        tests: assertionResults,
        ran: existsSync(ran)
          ? readFileSync(ran, "utf8").trim().split("\n")
          : [],
      }
    }
    const { status, files } = jest("0/play.test.js", "-t", "^play runs again$")
    focused = { status, results: files[0].assertionResults }
    rmSync(folder, { recursive: true, force: true })
  }, 120_000)

  test.each(cases)("%s", (name, _held, _value, outcome) => {
    const status = { fails: "failed", "is skipped": "pending", runs: "passed" }[
      outcome
    ]

    const { tests, ran } = results[name]

    expect(tests.map((r) => `${r.fullName}: ${r.status}`)).toEqual([
      `play runs: ${status}`,
      `play runs again: ${status}`,
      `play a.yml runs a.yml: ${status}`,
      `play b.yml runs b.yml: ${status}`,
      `alone: ${status}`,
      `each a.yml: ${status}`,
      `each b.yml: ${status}`,
      "no Ansible pure: passed",
    ])
    for (const { failureMessages } of tests.filter(
      (r) => r.status === "failed",
    )) {
      expect(failureMessages).toHaveLength(1)
      expect(failureMessages[0]).toMatch(message)
    }

    // Intent: a review finding of that change: Jest runs the other hooks of a block after one of them
    // fails, so a marked block still started its fixtures and then read what no play had written.
    const play = [
      "beforeAll",
      ...["beforeEach", "runs", "afterEach"],
      ...["beforeEach", "runs again", "afterEach"],
      "afterAll",
    ]
    expect(ran).toEqual([
      ...(outcome === "runs" ? play : []),
      "own beforeAll",
      "pure",
    ])
  })

  // Intent: a review finding of that change: the replaced block had a name of its own, so a run of one
  // of its tests by name found no test and passed.
  test("a run of one marked test by its name fails", () => {
    expect(focused.status).toBe(1)
    const failed = focused.results.filter((r) => r.status !== "pending")
    expect(failed.map((r) => `${r.fullName}: ${r.status}`)).toEqual([
      "play runs again: failed",
    ])
    expect(failed[0].failureMessages.join()).toMatch(message)
  })

  // Intent: a review finding of that change: ssh-session.test.ts runs `ansible`, which can be missing
  // where ansible-playbook is there.
  test("names another program that is missing", () => {
    const [module] = results["other-program"].tests
    expect(module.status).toBe("failed")
    expect(module.failureMessages.join()).toMatch(
      /Error: ansible is not on PATH.*HOME_OPS_TESTS_WITHOUT_ANSIBLE=1/s,
    )
  })
})
