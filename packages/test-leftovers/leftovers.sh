# shellcheck shell=bash
# A read-only Docker server architecture check can run first. Otherwise, source this in a bash test
# before it makes a temporary folder or uses docker. leftovers.py says what it does.
# The run ends in an EXIT trap: a test that needs one of its own calls end_test_run from it.
leftovers="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/leftovers.py"
leftovers_environment="$(python3 -I "$leftovers" begin "$$")" || exit 1
while IFS= read -r leftovers_variable; do
  [ -z "$leftovers_variable" ] || export "${leftovers_variable?}"
done <<<"$leftovers_environment"

end_test_run() {
  # A second signal, such as the one timeout sends to the whole process group, must not stop this halfway.
  trap '' INT TERM
  python3 -I "$leftovers" end "$$"
}
trap end_test_run EXIT
