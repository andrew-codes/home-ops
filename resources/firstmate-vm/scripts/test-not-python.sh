#!/usr/bin/env bash
# The project's tests that are not Python unittest: Jest, the Terraform tests and the alert rule
# tests. Each runs even when one before it fails, so one run reports every failure. The project's
# test target and the CI job that runs them apart from the Python parts both call this.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
status=0
jest || status=1
bash scripts/test-terraform.sh || status=1
bash scripts/test-rules.sh || status=1
exit "$status"
