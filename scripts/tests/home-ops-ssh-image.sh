# Sourced by the tests that run a job against real sshds. Begins the test run and builds the image they share.
TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TESTS_DIR/../../packages/test-leftovers/leftovers.sh"
image=home-ops-launcher-ssh-test:bookworm
printf '%s\n' 'FROM node:22-bookworm' \
  'RUN apt-get update && apt-get install -y --no-install-recommends openssh-server ansible-core' |
  docker build --quiet --label home-ops.test-run=kept --tag "$image" - >/dev/null
