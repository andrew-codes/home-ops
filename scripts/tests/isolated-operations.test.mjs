import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { test } from "node:test"

const nx = (...args) =>
  JSON.parse(
    execFileSync("yarn", ["nx", ...args], {
      cwd: new URL("../..", import.meta.url),
      encoding: "utf8",
      env: {
        ...process.env,
        NX_DAEMON: "false",
        NX_NO_CLOUD: "true",
        NX_LOAD_DOT_ENV_FILES: "false",
      },
      maxBuffer: 64 * 1024 * 1024,
    }),
  )

// These prerequisites build or check code locally. Treat unfamiliar names as
// operations so a new target does not need a deploy-like name to be caught.
const localTargets = new Set([
  "build",
  "compile",
  "generate",
  "lint",
  "package",
  "prepare",
  "test",
])

function foreignOperations(graph, root) {
  const project = root.target.project
  const paths = new Map([[root.id, root.id]])
  const operations = []
  for (const [current, route] of paths) {
    for (const { id } of [
      ...graph.dependencies[current],
      ...graph.continuousDependencies[current],
    ]) {
      if (paths.has(id)) continue
      const nextRoute = `${route} -> ${id}`
      paths.set(id, nextRoute)
      const target = graph.tasks[id].target
      if (
        target.project !== project &&
        !localTargets.has(target.target) &&
        !target.target.startsWith("test/")
      ) {
        operations.push(nextRoute)
      }
    }
  }
  return operations
}

// A single app or machine operation must not schedule another project's operations.
test("Nx app and resource plans do not schedule another project's operations", () => {
  const { nodes } = nx("graph", "--print").graph
  const projects = Object.values(nodes).filter(({ data }) =>
    /^(apps|deployments|resources)\//.test(data.root),
  )
  const targets = projects.flatMap(({ name, data }) =>
    Object.keys(data.targets ?? {}).map((target) => ({
      project: name,
      target,
    })),
  )
  assert.ok(targets.length > 0, "Nx returned no app or resource targets")

  const targetNames = new Set(targets.map(({ target }) => target))
  const { tasks: graph } = nx(
    "run-many",
    `--projects=${projects.map(({ name }) => name).join(",")}`,
    `--targets=${[...targetNames].join(",")}`,
    "--graph=stdout",
  )
  const roots = new Map(
    Object.values(graph.tasks).map((task) => [
      `${task.target.project}:${task.target.target}`,
      task,
    ]),
  )
  const violations = targets.flatMap(({ project, target }) => {
    const id = `${project}:${target}`
    const task = roots.get(id)
    assert.ok(task, `Nx omitted ${id} from the task graph`)
    return foreignOperations(graph, task)
  })
  assert.equal(violations.length, 0, violations.sort().join("\n"))
  console.log(
    `Checked ${targets.length} targets across ${projects.length} app and resource projects.`,
  )
})

// Ansible imports are invisible to Nx's TypeScript dependency analysis.
for (const [project, file] of [
  [
    "windows-dev",
    "resources/windows-dev/src/provision/tasks/install-media.yml",
  ],
  ["resource-k8s-ci", "resources/k8s-ci/src/provision/tasks/cluster-gate.yml"],
]) {
  test(`Changing ${file} selects Windows CI tests`, () => {
    const { graph, tasks } = nx(
      "affected",
      "--targets=test",
      `--files=${file}`,
      "--graph=stdout",
    )
    assert.ok(
      graph.dependencies["resource-windows-ci"].some(
        ({ type, target }) => type === "implicit" && target === project,
      ),
      `Nx lost the implicit Windows CI dependency on ${project}`,
    )
    assert.ok(
      tasks.tasks["resource-windows-ci:test"],
      "Nx did not select the Windows CI test",
    )
  })
}
