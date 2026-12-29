import sh from "shelljs"

const SWITCH = "HOME_OPS_TESTS_WITHOUT_ANSIBLE"

export const isInstalled = (program = "ansible-playbook"): boolean =>
  Boolean(sh.which(program))

/**
 * Marks a Jest block whose tests run ansible-playbook: `needsAnsible(describe)("deploy.yml", ...)`.
 * It takes `describe`, `it` or `test`, and what it returns has `each` too. Name `program` for tests that run
 * another of Ansible's programs instead.
 *
 * Where the program is missing, each test of the block fails and says so. A skip would let a run pass that
 * tested almost nothing. The tests keep their names, because a run of one name (`jest -t`) that finds no such
 * test also passes. The block's hooks do not run, so set up what its tests need inside the block, with Jest's
 * global hooks: the ones imported from `@jest/globals` still run. Only a person who runs the tests where
 * Ansible is not expected sets HOME_OPS_TESTS_WITHOUT_ANSIBLE=1: the block is then skipped. Where the program
 * is installed, the variable changes nothing.
 *
 * needs_ansible.py beside this file is the same check for unittest.
 */
export const needsAnsible = <T extends { skip: unknown }>(
  block: T,
  program = "ansible-playbook",
): T => {
  if (isInstalled(program)) return block
  if (process.env[SWITCH] === "1") return block.skip as T

  type Body = (...row: unknown[]) => void
  const fail = () => {
    throw new Error(
      `${program} is not on PATH, and these tests need it. Install Ansible, or set ` +
        `${SWITCH}=1 to skip them on a computer where Ansible is not expected.`,
    )
  }
  const failing = (body: Body): Body =>
    (block as unknown) === describe
      ? (...row) => {
          // Jest then fails every test of the block with this error and runs none of them.
          beforeAll(fail)
          // Jest would still run the block's own hooks, which start fixtures and read what a play wrote.
          const hooks = { beforeAll, beforeEach, afterEach, afterAll }
          const ignore = () => {}
          Object.assign(globalThis, {
            beforeAll: ignore,
            beforeEach: ignore,
            afterEach: ignore,
            afterAll: ignore,
          })
          try {
            body(...row)
          } finally {
            Object.assign(globalThis, hooks)
          }
        }
      : fail
  const { each } = block as unknown as {
    each: (...table: unknown[]) => (name: string, body: Body) => void
  }
  return Object.assign(
    (name: string, body: Body) =>
      (block as unknown as (name: string, body: Body) => void)(
        name,
        failing(body),
      ),
    {
      each:
        (...table: unknown[]) =>
        (name: string, body: Body) =>
          each(...table)(name, failing(body)),
    },
  ) as unknown as T
}
