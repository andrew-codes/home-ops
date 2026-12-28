import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { describe, test } from "node:test"
import ts from "typescript"

// Intent: type-checking a project with its tsconfig.test.json reads that project's own files. The
// shared include once ended in "*.{tj}s". TypeScript's patterns have no braces, so it matched no
// file, and no project's tests were type-checked.

const repository = path.resolve(import.meta.dirname, "..", "..")

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  { cwd: repository, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .split("\0")
  // Git still lists a tracked file that is deleted but not committed.
  .filter((file) => file && existsSync(path.join(repository, file)))

const typeChecked = (project) =>
  ts
    .getParsedCommandLineOfConfigFile(
      path.join(repository, project, "tsconfig.test.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
          throw new Error(ts.flattenDiagnosticMessageText(messageText, "\n"))
        },
      },
    )
    // Git's paths have forward slashes on Windows too; path.relative's do not.
    .fileNames.map((file) =>
      path
        .relative(path.join(repository, project), file)
        .replaceAll(path.sep, "/"),
    )

const config = "/tsconfig.test.json"
const projects = files
  .filter((file) => file.endsWith(config))
  .map((file) => file.slice(0, -config.length))

test("there are projects to check", () => {
  assert.ok(projects.includes("packages/configure-jest"))
})

for (const project of projects) {
  describe(`the type check of ${project}`, () => {
    test("reads its sources, scripts and tests", () => {
      const own = files
        .filter((file) => file.startsWith(`${project}/`))
        .map((file) => file.slice(project.length + 1))
        .filter((file) =>
          /^(src|scripts|__tests__)\/.*\.[jt]s$|\.test\.[jt]s$/.test(file),
        )
      const read = new Set(typeChecked(project))

      assert.deepEqual(
        own.filter((file) => !read.has(file)),
        [],
      )
    })

    test("reads no other project's files", () => {
      assert.deepEqual(
        typeChecked(project).filter((file) => file.startsWith("../")),
        [],
      )
    })
  })
}
