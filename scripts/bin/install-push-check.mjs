#!/usr/bin/env node
// Installs this clone's pre-push hook, which runs push-check.py. The root package.json runs it on every install.
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"

const MARK = "# home-ops push check"
// The check is read from origin/main at each push, so a branch from before it is checked too, a branch cannot weaken
// the check of its own push, and a fetch brings a newer one.
const HOOK = `#!/bin/sh
${MARK}: written by scripts/bin/install-push-check.mjs.
folder="$(mktemp -d)" || exit 1
trap 'rm -rf "$folder"' EXIT
for name in push-check.py docs-check.py; do
  git show "refs/remotes/origin/main:scripts/bin/$name" >"$folder/$name" || {
    echo "push check: NOT CHECKED, so refused: origin/main has no scripts/bin/$name" >&2
    exit 2
  }
done
python=python3
command -v python3 >/dev/null 2>&1 || python=python
"$python" "$folder/push-check.py" --pre-push "$@"
`

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()

const succeeds = (...args) => {
  try {
    git(...args)
    return true
  } catch {
    return false
  }
}

function install() {
  // A copy of the files with no repository has nothing to push.
  if (!succeeds("rev-parse", "--git-common-dir")) return
  const hook = join(
    resolve(git("rev-parse", "--git-common-dir")),
    "hooks",
    "pre-push",
  )
  // A hooks folder set in the configuration may serve every repository, so nothing is written there.
  if (resolve(git("rev-parse", "--git-path", "hooks")) !== dirname(hook))
    throw new Error(
      "core.hooksPath is set, so the push check is not installed. Call it from that pre-push hook.",
    )
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARK))
    throw new Error(
      "another pre-push hook is installed, so the push check is not. Join the two by hand.",
    )
  // Without the check on origin/main the hook could only refuse every push. Failing says the clone is not protected.
  if (
    !succeeds(
      "cat-file",
      "-e",
      "refs/remotes/origin/main:scripts/bin/push-check.py",
    )
  )
    throw new Error(
      "origin/main has no push check, so none is installed. Run `git fetch origin main`, then " +
        "`node scripts/bin/install-push-check.mjs`.",
    )
  mkdirSync(dirname(hook), { recursive: true })
  // Replaced whole, never rewritten: git passes an empty hook, so a push landing mid-write would go unchecked. The
  // worktrees of a clone share this file, and any of them may be pushing.
  const next = `${hook}.${process.pid}`
  writeFileSync(next, HOOK)
  chmodSync(next, 0o755)
  renameSync(next, hook)
}

// A CI job has no sign-in for the private word list, so the hook there would refuse every push a job makes.
if (!process.env.CI) install()
