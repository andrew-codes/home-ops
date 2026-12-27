// Intent (the captain's ask, HOO-981's runner-network part): no home-ops command
// can move the Mac mini off the home network. Every nx target of every project
// in the repository is listed, and none may run a runner-network mode, and no
// runner-network code stays tracked in this project.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.resolve(__dirname, "../../../..")
const RUNNER_COMMAND = /unifi:runner-|scripts\/runner\.ts/

const trackedFiles = (pattern: string): string[] =>
  execFileSync("git", ["ls-files", "--", pattern], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)

test("no nx target in the repository runs a runner-network mode", () => {
  const targets = trackedFiles("*project.json").flatMap((file) => {
    const { targets: named = {} } = JSON.parse(
      readFileSync(path.join(ROOT, file), "utf8"),
    ) as { targets?: Record<string, unknown> }
    return Object.entries(named).map(([name, target]) => ({
      file,
      name,
      text: JSON.stringify(target),
    }))
  })

  expect(targets.length).toBeGreaterThan(0)
  expect(
    targets
      .filter(
        ({ file, name, text }) =>
          RUNNER_COMMAND.test(text) ||
          (file === "apps/unifi/project.json" && /^runner-/.test(name)),
      )
      .map(({ file, name }) => `${file}: ${name}`),
  ).toEqual([])
})

test("no runner-network code is tracked in the unifi project", () => {
  expect([
    ...trackedFiles("apps/unifi/src/runner"),
    ...trackedFiles("apps/unifi/scripts/runner.ts"),
  ]).toEqual([])
})
