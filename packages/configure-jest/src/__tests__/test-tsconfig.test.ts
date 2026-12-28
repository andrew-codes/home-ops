import { spawnSync } from "child_process"
import fs from "fs"
import path from "path"
import ts from "typescript"

// Intent: type-checking a project with its tsconfig.test.json reads that project's own files. The
// shared include once ended in "*.{tj}s". TypeScript's patterns have no braces, so it matched no
// file, and no project's tests were type-checked.

const repository = path.join(__dirname, "../../../..")

const listed = (...patterns: string[]): string[] => {
  const git = spawnSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...patterns,
    ],
    { cwd: repository, encoding: "utf8" },
  )
  if (git.status !== 0) throw new Error(git.stderr)
  // Git still lists a tracked file that is deleted but not committed.
  return git.stdout
    .split("\0")
    .filter((file) => file && fs.existsSync(path.join(repository, file)))
}

const typeChecked = (project: string): string[] => {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(repository, project, "tsconfig.test.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
        throw new Error(ts.flattenDiagnosticMessageText(messageText, "\n"))
      },
    },
  )
  return (config?.fileNames ?? []).map((file) =>
    path.relative(path.join(repository, project), file),
  )
}

const projects = listed("*/tsconfig.test.json").map((file) =>
  path.dirname(file),
)

test("there are projects to check", () => {
  expect(projects).toContain("packages/configure-jest")
})

describe.each(projects)("the type check of %s", (project) => {
  test("reads its sources, scripts and tests", () => {
    const own = listed(project)
      .map((file) => path.relative(project, file))
      .filter((file) => /^(src|scripts)\/.*\.[jt]s$|\.test\.[jt]s$/.test(file))

    expect(typeChecked(project)).toEqual(expect.arrayContaining(own))
  })

  test("reads no other project's files", () => {
    const outside = typeChecked(project).filter((file) => file.startsWith(".."))

    expect(outside).toEqual([])
  })
})
