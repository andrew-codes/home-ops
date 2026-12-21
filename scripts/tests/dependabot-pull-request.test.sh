#!/usr/bin/env bash
#
# Checks how the Verify workflow behaves when GitHub starts it as dependabot[bot] and as
# a person. Dependabot's runs get no Actions secrets, and its login contains brackets,
# which are not valid in a Docker image name. The workflow's `if` and `env` are read from
# the named jobs and steps and evaluated for each actor.
#
#   scripts/tests/dependabot-pull-request.test.sh [workflow file]

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOW="${1:-$TESTS_DIR/../../.github/workflows/pull-request-master.yml}"

node - "$WORKFLOW" <<'JS'
const fs = require("fs")
const lines = fs.readFileSync(process.argv[2], "utf8").replace(/\r/g, "").split("\n")

// Reads `jobs.<id>.steps[]` as { job, name, if, env, text } from the workflow's fixed layout.
const steps = []
let job = null
let step = null
for (const line of lines) {
  const j = line.match(/^  (\w+):\s*$/)
  if (j) { job = j[1]; step = null; continue }
  if (/^\S/.test(line)) { job = null; step = null }
  if (!job) continue
  const s = line.match(/^      - (?:name: (.*)|(\w+):.*)$/)
  if (s) {
    step = { job, name: (s[1] ?? "").replace(/^"|"$/g, ""), env: {}, text: "" }
    steps.push(step)
  }
  if (!step) continue
  step.text += line + "\n"
  const i = line.match(/^        if: (.*)$/)
  if (i) step.if = i[1]
  const e = line.match(/^          (\w+): (.*)$/)
  if (e && /^        env:/m.test(step.text)) step.env[e[1]] = e[2].replace(/^"|"$/g, "")
  const n = line.match(/^      - name: (.*)$/)
  if (n) step.name = n[1].replace(/^"|"$/g, "")
}

// Evaluates the subset of GitHub expressions the workflow uses.
const evaluate = (expr, ctx) => {
  const tokens = expr.match(/'[^']*'|[\w.]+\(\)|[\w.]+|&&|\|\||!=|==|!|\(|\)/g) ?? []
  let p = 0
  const primary = () => {
    const t = tokens[p++]
    if (t === "(") { const v = or(); p++; return v }
    if (t === "!") return !primary()
    if (t.startsWith("'")) return t.slice(1, -1)
    if (t === "always()") return true
    if (t in ctx) return ctx[t]
    throw new Error(`unsupported expression token ${t} in: ${expr}`)
  }
  const cmp = () => {
    let v = primary()
    while (tokens[p] === "==" || tokens[p] === "!=") {
      const op = tokens[p++]
      const r = primary()
      v = op === "==" ? v === r : v !== r
    }
    return v
  }
  const and = () => { let v = cmp(); while (tokens[p] === "&&") { p++; const r = cmp(); v = v && r } return v }
  const or = () => { let v = and(); while (tokens[p] === "||") { p++; const r = and(); v = v || r } return v }
  return or()
}
const fill = (value, ctx) =>
  value.replace(/\$\{\{(.*?)\}\}/g, (_, e) => String(evaluate(e.trim(), ctx) ?? ""))

const owner = "andrew-codes"
const actors = ["dependabot[bot]", "andrew-codes"]
const context = (actor) => ({
  "github.actor": actor,
  "github.repository_owner": owner,
  "github.event_name": "pull_request",
})
const find = (jobId, name) => steps.find((s) => s.job === jobId && s.name === name)
const runs = (s, actor) => !s.if || Boolean(evaluate(s.if, context(actor)))
const usesSecret = (s) => /\$\{\{[^}]*secrets\.(?!GITHUB_TOKEN)/.test(s.text)

let failures = 0
const check = (name, expected, actual) => {
  if (expected === actual) return console.log(`ok    ${name}`)
  console.log(`FAIL  ${name}\n      expected: ${expected}\n      actual:   ${actual}`)
  failures++
}

const coverage = find("run_tests", "Coverage")
const compile = find("build", "Compile affected apps")
if (!coverage || !compile) {
  console.log("FAIL  workflow no longer has run_tests/Coverage and build/Compile affected apps")
  process.exit(1)
}

for (const actor of actors) {
  const image = fill(compile.env.GITHUB_USERNAME ?? "", context(actor))
  check(`Package step names images after the repository owner for ${actor}`, owner, image)
}
check("Coverage is skipped for dependabot[bot]", "false", String(runs(coverage, "dependabot[bot]")))
check("Coverage runs for a person", "true", String(runs(coverage, "andrew-codes")))

const botSecretSteps = steps
  .filter((s) => usesSecret(s) && runs(s, "dependabot[bot]"))
  .map((s) => `${s.job}/${s.name}`)
  .join(",")
check("dependabot[bot] runs no step that needs an Actions secret", "", botSecretSteps)
process.exit(failures ? 1 : 0)
JS
