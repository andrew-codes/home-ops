import { accessSync, constants } from "node:fs"
import { delimiter, join } from "node:path"

const SWITCH = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"

const hasAnsible = (process.env.PATH ?? "").split(delimiter).some((folder) => {
  try {
    accessSync(join(folder, "ansible-playbook"), constants.X_OK)
    return true
  } catch {
    return false
  }
})

const fail = () => {
  throw new Error(
    "ansible-playbook is not on PATH, and these tests need it. Install Ansible, or set " +
      `${SWITCH}=1 to skip them on a computer where Ansible is not expected.`,
  )
}

/**
 * Marks a Jest block whose tests run ansible-playbook: `needsAnsible(describe)("deploy.yml", ...)`.
 * It takes `describe`, `it` or `test`, and what it returns has `each` too.
 *
 * Where ansible-playbook is missing, the block becomes one failing test that says so. A skip would let a run
 * pass that tested almost nothing. Only a person who runs the tests where Ansible is not expected sets
 * HOME_OPS_TESTS_WITHOUT_ANSIBLE=1: the block is then skipped. Where ansible-playbook is installed, the
 * variable changes nothing.
 *
 * needs_ansible.py beside this file is the same check for unittest.
 */
export const needsAnsible = <T extends { skip: unknown }>(block: T): T => {
  if (hasAnsible) return block
  if (process.env[SWITCH] === "1") return block.skip as T
  return Object.assign((name: string) => test(name, fail), {
    each:
      (...table: Parameters<typeof test.each>) =>
      (name: string) =>
        test.each(...table)(name, fail),
  }) as unknown as T
}
