#!/usr/bin/env node
// Installs push-check.py as this clone's pre-push hook. The root package.json runs it on every install.
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MARK = "# home-ops push check"
// The hook runs a copy kept beside the repository, so a branch from before the check is checked too, and a branch
// cannot weaken the check of its own push.
const HOOK = `#!/bin/sh
${MARK}: written by scripts/bin/install-push-check.mjs.
script="$(git rev-parse --git-common-dir)/home-ops-push-check/push-check.py"
python=python3
command -v python3 >/dev/null 2>&1 || python=python
exec "$python" "$script" --pre-push "$@"
`

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()

function install() {
  let common
  try {
    common = resolve(git("rev-parse", "--git-common-dir"))
  } catch {
    return // A copy of the files with no repository has nothing to push.
  }
  const hook = join(common, "hooks", "pre-push")
  // A hooks folder set in the configuration may serve every repository, so nothing is written there.
  if (resolve(git("rev-parse", "--git-path", "hooks")) !== dirname(hook))
    throw new Error(
      "core.hooksPath is set, so the push check is not installed. Call it from that pre-push hook.",
    )
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARK))
    throw new Error(
      "another pre-push hook is installed, so the push check is not. Join the two by hand.",
    )
  const source = dirname(fileURLToPath(import.meta.url))
  const copies = join(common, "home-ops-push-check")
  mkdirSync(copies, { recursive: true })
  for (const name of ["push-check.py", "docs-check.py"])
    copyFileSync(join(source, name), join(copies, name))
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, HOOK)
  chmodSync(hook, 0o755)
}

// A CI job has no sign-in for the private word list, so the hook there would refuse every push a job makes.
if (!process.env.CI) install()
