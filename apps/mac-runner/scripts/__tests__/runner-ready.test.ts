import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: deploy and verify judge the installed GitHub Actions runner by one command (the entry
// points the launcher starts, and the pinned version), so a runner with a missing entry point is
// not ready. The command is rendered from the deployment's vars and run for real.
const vars = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "deployment",
  "vars",
  "main.yml",
)
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const ready = (missing: "config.sh" | "run.sh" | undefined) => {
  const dir = mkdtempSync(path.join(tmpdir(), "runner-ready-"))
  try {
    mkdirSync(path.join(dir, "bin"))
    for (const name of ["config.sh", "run.sh"]) {
      if (name === missing) continue
      writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 })
    }
    writeFileSync(
      path.join(dir, "bin", "Runner.Listener"),
      "#!/bin/sh\necho 2.339.1\n",
    )
    chmodSync(path.join(dir, "bin", "Runner.Listener"), 0o755)
    const playbook = path.join(dir, "play.yml")
    writeFileSync(
      playbook,
      [
        "- hosts: localhost",
        "  gather_facts: false",
        `  vars_files: [${JSON.stringify(vars)}]`,
        "  tasks:",
        '    - ansible.builtin.shell: "{{ runner_ready_command }}"',
        "      register: ready",
        "    - ansible.builtin.debug:",
        '        msg: "version={{ ready.stdout }}"',
        "",
      ].join("\n"),
    )
    const run = spawnSync(
      "ansible-playbook",
      [
        "--connection",
        "local",
        "--inventory",
        "localhost,",
        "--extra-vars",
        JSON.stringify({ actions_runner_dir: dir, admin_username: "andrew" }),
        playbook,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, ANSIBLE_NOCOLOR: "1" },
      },
    )
    return { ok: run.status === 0, out: run.stdout }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

;(hasAnsible ? describe : describe.skip)("runner_ready_command", () => {
  it("answers the pinned version when both entry points and the listener are there", () => {
    const result = ready(undefined)
    expect(result.ok).toBe(true)
    expect(result.out).toContain("version=2.339.1")
  })

  it.each(["config.sh", "run.sh"] as const)(
    "is not ready when %s is missing",
    (name) => {
      expect(ready(name).ok).toBe(false)
    },
  )
})
