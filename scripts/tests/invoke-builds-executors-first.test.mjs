#!/usr/bin/env node
/**
 * Checks that nx builds packages/nx-executors before every target that runs its invoke
 * executor. The settings reader is bundled into that build, so a target that ran with an old
 * one reported a newly added configuration name as not found. Asks the real nx for the task
 * graph and runs no target.
 *
 * nx.json does this with a "**" default, which nx uses only for a target with no default under
 * its own name. A default keyed by the executor would replace those of deploy, publish and
 * provision, and "*" would miss names that hold a slash. A target's own dependsOn also replaces
 * the default, so it must lead to the build itself.
 *
 *   scripts/tests/invoke-builds-executors-first.test.mjs
 */
import { execFileSync } from "node:child_process"
import path from "node:path"

const EXECUTOR = "@ha/nx-executors:invoke"
const BUILD = "nx-executors:prepare"

const nx = (...args) =>
  JSON.parse(
    execFileSync("yarn", ["nx", ...args], {
      cwd: path.resolve(import.meta.dirname, "..", ".."),
      encoding: "utf8",
      // A daemon left running by another nx command may hold an older graph.
      env: { ...process.env, NX_DAEMON: "false" },
      maxBuffer: 64 * 1024 * 1024,
    }),
  )

const { nodes } = nx("graph", "--print").graph
const invokeTargets = Object.entries(nodes).flatMap(([project, { data }]) =>
  Object.entries(data.targets)
    .filter(([, { executor }]) => executor === EXECUTOR)
    .map(([target]) => ({ project, target })),
)
if (invokeTargets.length === 0) {
  console.error(
    `FAIL  no target runs ${EXECUTOR}, so there is nothing to check`,
  )
  process.exit(1)
}

const targetNames = [...new Set(invokeTargets.map(({ target }) => target))]
const { dependencies } = nx(
  "run-many",
  `--targets=${targetNames.join(",")}`,
  "--graph=stdout",
).tasks

const buildsFirst = (task) => {
  const seen = new Set([task])
  for (const current of seen) {
    for (const { id } of dependencies[current]) seen.add(id)
  }
  return seen.has(BUILD)
}

const missing = invokeTargets
  .map(({ project, target }) => `${project}:${target}`)
  .filter((task) => !buildsFirst(task))
for (const task of missing) {
  console.error(`FAIL  ${task} would run without ${BUILD} first`)
}
if (missing.length > 0) {
  console.error(
    `${missing.length} of ${invokeTargets.length} invoke targets failed`,
  )
  process.exit(1)
}
console.log(
  `ok    ${BUILD} runs before all ${invokeTargets.length} invoke targets`,
)
