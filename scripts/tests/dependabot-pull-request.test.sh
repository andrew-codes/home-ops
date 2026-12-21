#!/usr/bin/env bash
#
# Checks that the Verify workflow can pass on a pull request Dependabot opens. Both of
# its jobs failed on PR 1326, the first one Dependabot opened against this workflow.
# GitHub starts those runs as the user `dependabot[bot]` and gives
# them none of the repository's Actions secrets.
#
#   scripts/tests/dependabot-pull-request.test.sh [workflow file]

set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKFLOW="${1:-$TESTS_DIR/../../.github/workflows/pull-request-master.yml}"
workflow="$(tr -d '\r' <"$WORKFLOW")"

failures=0
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1"
    echo "      expected: $2"
    echo "      actual:   $3"
    failures=$((failures + 1))
  fi
}

# The package step names each image ghcr.io/<GITHUB_USERNAME>/<app>.
owner="$(sed -n 's/^ *GITHUB_USERNAME: *//p' <<<"$workflow")"
owner="${owner//'${{ github.actor }}'/dependabot[bot]}"
owner="${owner//'${{ github.repository_owner }}'/andrew-codes}"
check "Dependabot's images are named after the repository owner" "andrew-codes" "$owner"

# One line per step that reads an Actions secret and that Dependabot would still run.
needs_secret="$(awk '
  function done_step() { if (secret && !skipped) print name; name = ""; secret = 0; skipped = 0 }
  /^      - / { done_step() }
  /^      - name: / { name = substr($0, 15) }
  /\$\{\{ *secrets\./ && !/secrets\.GITHUB_TOKEN/ { secret = 1 }
  /^        if: .*github\.actor != '"'dependabot\[bot\]'"'/ { skipped = 1 }
  END { done_step() }
' <<<"$workflow")"
check "Dependabot runs no step that needs an Actions secret" "" "$needs_secret"

[ "$failures" -eq 0 ]
