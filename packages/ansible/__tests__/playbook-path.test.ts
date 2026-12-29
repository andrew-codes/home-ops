import { expect, test } from "@jest/globals"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runPlaybook } from "../src/index"
import { needsAnsible } from "../testing/needs-ansible"

needsAnsible(test)(
  "runs a playbook whose path contains spaces and an apostrophe",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "ansible path's "))
    const playbook = join(directory, "playbook.yml")
    const result = join(directory, "result.txt")
    writeFileSync(
      playbook,
      `- hosts: all
  connection: local
  gather_facts: false
  tasks:
    - ansible.builtin.copy:
        dest: ${JSON.stringify(result)}
        content: "playbook ran"
`,
    )
    try {
      await runPlaybook(playbook, { playChecks: ["localhost"] })
      expect(readFileSync(result, "utf8")).toBe("playbook ran")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
  30_000,
)
