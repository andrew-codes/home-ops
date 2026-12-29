import { describe, expect, test } from "@jest/globals"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sh from "shelljs"
import { needsAnsible } from "../testing/needs-ansible"

const library = join(__dirname, "..", "library")
const connectionPlugins = join(__dirname, "..", "testing", "connection_plugins")
const secret = `S3cretStandIn p'a"s$(id){{ 7*7 }}{% raw %}\\ ü`

let directory: string
let staged: string
let out: string

/**
 * Runs the tasks with ansible-playbook on this computer through the staging connection,
 * which keeps a copy of every file Ansible stages. Returns the exit code, the output and
 * the registered results of the tasks named one, two and three.
 */
const play = (
  tasks: string,
  { pipelining = true, check = false } = {},
): { code: number; output: string; results: Record<string, any> } => {
  const playbook = join(directory, "play.yml")
  const results = join(directory, "results.json")
  // As runPlaybook hands over a secret variable: read from its environment, never a template.
  writeFileSync(
    join(directory, "vars.json"),
    JSON.stringify({
      secret: `{{ (lookup("ansible.builtin.env", "HA_ANSIBLE_SECRET_VARS") | from_json)["secret"] }}`,
      out,
      gid: String(process.getgid!()),
      ansible_connection: "staging",
      ansible_python_interpreter: sh.which("python3")!.toString(),
    }),
  )
  writeFileSync(join(directory, "secret.j2"), "password={{ secret }}\n")
  writeFileSync(
    playbook,
    `- hosts: all
  gather_facts: false
  vars:
    ansible_pipelining: ${pipelining}
  tasks:
${tasks}
    - name: Keep the results
      ansible.builtin.copy:
        dest: ${results}
        content: "{{ {'one': one | default(none), 'two': two | default(none), 'three': three | default(none)} | to_json }}"
      check_mode: false
      vars:
        ansible_pipelining: true
`,
  )
  const done = spawnSync(
    "ansible-playbook",
    [
      "--inventory",
      "localhost,",
      "--extra-vars",
      `@${join(directory, "vars.json")}`,
      ...(check ? ["--check"] : []),
      playbook,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ANSIBLE_LIBRARY: library,
        ANSIBLE_CONNECTION_PLUGINS: connectionPlugins,
        ANSIBLE_HOME: join(directory, "home"),
        ANSIBLE_LOCAL_TEMP: join(directory, "local-tmp"),
        ANSIBLE_REMOTE_TEMP: join(directory, "remote-tmp"),
        ANSIBLE_LOCALHOST_WARNING: "False",
        ANSIBLE_NOCOLOR: "1",
        STAGED_FILES: staged,
        HA_ANSIBLE_SECRET_VARS: JSON.stringify({ secret }),
      },
    },
  )
  return {
    code: done.status!,
    output: done.stdout + done.stderr,
    results: existsSync(results)
      ? JSON.parse(readFileSync(results, "utf8"))
      : {},
  }
}

const task = (name: string, args: Record<string, string>, extra = "") =>
  `    - secret_file:
${Object.entries(args)
  .map(([key, value]) => `        ${key}: ${JSON.stringify(value)}`)
  .join("\n")}
      register: ${name}
      no_log: true
${extra}`

const modeOf = (path: string) => statSync(path).mode & 0o7777

/** The staged files that hold the secret, or any part of it a write could split it into. */
const stagedWithSecret = () =>
  readdirSync(staged).filter((name) => {
    const data = readFileSync(join(staged, name), "utf8")
    return data.includes("S3cretStandIn") || data.includes("7*7 }}{% raw")
  })

const leftovers = () =>
  readdirSync(out).filter((name) => name.startsWith(".secret_file-"))

// The hooks are Jest's global ones, which needsAnsible keeps from running where Ansible is missing.
const suite = (name: string, tests: () => void) =>
  needsAnsible(describe)(name, () => {
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), "secret-file-"))
      staged = join(directory, "staged")
      out = join(directory, "out")
      mkdirSync(staged)
      mkdirSync(out)
    })

    afterEach(() => {
      rmSync(directory, { recursive: true, force: true })
    })

    tests()
  })

suite("secret_file", () => {
  test("writes the content exactly, with its mode and group, and changes nothing the second time", () => {
    const dest = join(out, "credentials")
    const args = {
      content: "password={{ secret }}\n",
      dest,
      mode: "0640",
      group: "{{ gid }}",
    }
    const first = play(task("one", args) + task("two", args))

    expect(first.code).toBe(0)
    expect(readFileSync(dest, "utf8")).toBe(`password=${secret}\n`)
    expect(modeOf(dest)).toBe(0o640)
    expect(statSync(dest).gid).toBe(process.getgid!())
    expect(first.results.one.changed).toBe(true)
    expect(first.results.two.changed).toBe(false)
    expect(first.output).not.toContain("S3cretStandIn")
    expect(leftovers()).toEqual([])
  }, 120_000)

  test("puts back a mode or content that drifted, and reports it", () => {
    const dest = join(out, "credentials")
    writeFileSync(dest, `password=${secret}\n`, { mode: 0o644 })
    const mode = play(
      task("one", { content: "password={{ secret }}\n", dest, mode: "0600" }),
    )
    expect(mode.code).toBe(0)
    expect(mode.results.one.changed).toBe(true)
    expect(modeOf(dest)).toBe(0o600)

    writeFileSync(dest, "password=old\n")
    const content = play(
      task("one", { content: "password={{ secret }}\n", dest, mode: "0600" }),
    )
    expect(content.code).toBe(0)
    expect(content.results.one.changed).toBe(true)
    expect(readFileSync(dest, "utf8")).toBe(`password=${secret}\n`)
    expect(modeOf(dest)).toBe(0o600)
    expect(leftovers()).toEqual([])
  }, 120_000)

  test("in check mode reports the change and writes nothing", () => {
    const dest = join(out, "credentials")
    writeFileSync(dest, "password=old\n", { mode: 0o600 })
    const result = play(
      task("one", { content: "password={{ secret }}\n", dest, mode: "0600" }),
      { check: true },
    )

    expect(result.code).toBe(0)
    expect(result.results.one.changed).toBe(true)
    expect(readFileSync(dest, "utf8")).toBe("password=old\n")
    expect(leftovers()).toEqual([])
  }, 120_000)

  test.each([
    ["without a mode", { dest: "{{ out }}/credentials" }, "needs a mode"],
    [
      "into a folder that does not exist",
      { dest: "{{ out }}/missing/credentials", mode: "0600" },
      "does not exist",
    ],
    ["onto a folder", { dest: "{{ out }}", mode: "0600" }, "is a folder"],
  ])(
    "refuses to write %s and leaves nothing behind",
    (_name, args, message) => {
      const result = play(
        task(
          "one",
          { content: "password={{ secret }}\n", ...args },
          "      ignore_errors: true\n",
        ),
      )

      expect(result.code).toBe(0)
      expect(result.results.one.failed).toBe(true)
      expect(result.results.one.msg).toContain(message)
      expect(readdirSync(out)).toEqual([])
    },
    120_000,
  )
})

// A run killed while Ansible stages a file leaves it on the computer that ran it. The
// first three rows show that the staging connection sees each way a secret can be staged.
suite("what Ansible stages on the computer that runs it", () => {
  const dest = "{{ out }}/credentials"
  test.each([
    [
      "copy with the secret as content",
      `    - ansible.builtin.copy: {content: "password={{ secret }}\\n", dest: "${dest}", mode: "0600"}\n      no_log: true\n`,
      true,
      true,
    ],
    [
      "template",
      `    - ansible.builtin.template: {src: "{{ playbook_dir }}/secret.j2", dest: "${dest}", mode: "0600"}\n      no_log: true\n`,
      true,
      true,
    ],
    [
      "secret_file without pipelining",
      task("one", { content: "password={{ secret }}\n", dest, mode: "0600" }),
      false,
      true,
    ],
    [
      "secret_file, pipelined",
      task("one", { content: "password={{ secret }}\n", dest, mode: "0600" }),
      true,
      false,
    ],
  ])(
    "%s",
    (_name, tasks, pipelining, holdsSecret) => {
      const result = play(tasks, { pipelining })

      expect(result.code).toBe(0)
      expect(readFileSync(join(out, "credentials"), "utf8")).toBe(
        `password=${secret}\n`,
      )
      expect(stagedWithSecret().length > 0).toBe(holdsSecret)
    },
    120_000,
  )
})
