#!/usr/bin/env bash
# Tests the Alertmanager config in deployments/base/alerting/vmalertmanager.yaml
# with amtool: the config loads, every kind of alert goes to the right receivers,
# and the Jira work item (summary, labels, description) renders as intended.
# Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vmalertmanager="$root/../../deployments/base/alerting/vmalertmanager.yaml"
# Keep in step with the Alertmanager version the VictoriaMetrics operator deploys
# (VM_VMALERTMANAGER_VERSION default in the vm-operator release). The Jira
# receiver needs v0.33 or newer.
image="prom/alertmanager:v0.34.1"
# yq runs in docker too, so a developer machine and CI read the YAML the same way
# whichever yq (or none) is installed. It reads standard input.
yq_image="mikefarah/yq:4.54.3"
yq() { docker run --rm -i "$yq_image" "$@"; }

. "$root/../../packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"
mkdir -p "$work/secrets"

yq -r '.spec.configRawYaml' <"$vmalertmanager" >"$work/alertmanager.yml"
# The receivers read these files at send time. Empty stand-ins are enough here.
for name in home-assistant-webhook-url healthchecks-ping-url jira-user jira-api-token; do
  printf 'x' >"$work/secrets/$name"
done
cp "$root/tests/jira-alert-data.json" "$work/"

amtool() {
  docker run --rm \
    -v "$work:/work:ro" \
    -v "$work/secrets:/etc/vm/secrets/alertmanager-receivers:ro" \
    --entrypoint amtool "$image" "$@"
}

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

echo "config loads"
amtool check-config /work/alertmanager.yml >/dev/null

# route <receivers it must reach> <alert labels...>
route() {
  local expected="$1"
  shift
  amtool config routes test --config.file=/work/alertmanager.yml --verify.receivers="$expected" "$@" >/dev/null ||
    fail "expected receivers [$expected] for: $*"
  echo "routes $* -> $expected"
}
route "jira-incidents,home-assistant" severity=critical alertname=KubeletDown
route "jira-incidents,home-assistant" severity=warning incident=true alertname=TargetDown
trivy_rules="$root/../../deployments/production/alerting/trivy-vmrules.yaml"
for alert in CriticalImageFinding CriticalConfigurationFinding CriticalClusterConfigurationFinding CriticalRoleFinding CriticalClusterRoleFinding TrivyReportsMissing; do
  labels="$(yq -r '.spec.groups[].rules[] | select(.alert == "'"$alert"'") | (["alertname=" + .alert] + (.labels | to_entries | map(.key + "=" + .value)))[]' <"$trivy_rules")"
  [[ -n "$labels" ]] || fail "no Trivy rule $alert"
  mapfile -t rule_labels <<<"$labels"
  route "jira-incidents,home-assistant" "${rule_labels[@]}"
  matched="$(amtool config routes test --tree --config.file=/work/alertmanager.yml "${rule_labels[@]}")"
  grep -qF '{category="security"}  receiver: home-assistant' <<<"$matched" || fail "$alert does not reach the daily security route: $matched"
done
security_repeat="$(yq -r '.route.routes[] | select(.matchers[]? == "category = \"security\"") | .repeat_interval' <"$work/alertmanager.yml")"
[[ "$security_repeat" == "24h" ]] || fail "security repeat interval was: $security_repeat"
# Both critical and incident: still one work item, not two.
route "jira-incidents,home-assistant" severity=critical incident=true alertname=Both
route "home-assistant" severity=warning alertname=KubePodCrashLooping
route "healthchecks" severity=none alertname=Watchdog
route "jira-incidents,home-assistant" severity=critical alertname=StorageLinkDown
# push_only <rule file> <rule> <labels its query returns, as a map>
# The alert pushes and opens no work item. The query's labels are given here because
# the rule file does not list them. As in vmalert, the group's labels, the rule's
# labels and then the two names override them. amtool reads each value as matcher
# syntax, so the values are quoted. The labels stay in rule_labels for the caller.
push_only() {
  local rule_file="$root/../../deployments/production/alerting/$1" alert="$2" query_labels="$3" labels count
  labels="$(yq -r '.spec.groups[] | . as $group | .rules[] | select(.alert == "'"$alert"'") |
    ('"$query_labels"' * ($group.labels // {}) * (.labels // {}) * {"alertname": .alert, "alertgroup": $group.name}) |
    to_entries[] | .key + "=" + (.value | @json)' <"$rule_file")"
  # Two rules can share a name, and one route test would then read a mix of their labels.
  count="$(grep -c '^alertname=' <<<"$labels" || true)"
  [[ "$count" == 1 ]] || fail "expected one rule $alert in $rule_file, found $count"
  mapfile -t rule_labels <<<"$labels"
  route "home-assistant" "${rule_labels[@]}"
}
# nightly_backup <rule> <labels its query returns, as a map>
nightly_backup() {
  push_only nightly-backup-vmrules.yaml "$1" "$2"
  # A severity such as none reaches the push too, so the route alone does not show it.
  [[ " ${rule_labels[*]} " == *' severity="warning" '* ]] || fail "$1 is not a warning: ${rule_labels[*]}"
}
for name in VeleroBackupStale VeleroBackupMissing; do
  nightly_backup "$name" '{"schedule": "velero-offsite"}'
done
for name in HomeAssistantDatabaseBackupStale HomeAssistantDatabaseBackupMissing; do
  nightly_backup "$name" '{"namespace": "default", "cronjob": "home-assistant-postgres-backup"}'
done
for name in LicenseDatabaseBackupStale LicenseDatabaseBackupMissing; do
  nightly_backup "$name" '{"namespace": "default", "cronjob": "license-db-backup"}'
done
for name in LicenseDatabaseCopyUnverified LicenseDatabaseCopyCheckMissing; do
  nightly_backup "$name" '{"namespace": "default", "cronjob": "license-db-backup-check"}'
done
for name in LicenseDatabaseOffsiteUnverified LicenseDatabaseOffsiteCheckMissing; do
  nightly_backup "$name" '{"namespace": "default", "cronjob": "license-db-backup-offsite-check"}'
done
# The PS5 bridge's PlayStation sign-in alerts (logs vmalert).
push_only ps5-vmrules.yaml PlayStationSignInLost '{"account": "ExampleGamer", "stats_result": "lost_sign_ins"}'
push_only ps5-vmrules.yaml PlayStationSignInFailing '{"stats_result": "failed_polls"}'

# The storage link push must not wait in the shared critical group (group_wait
# 30s, group_interval 5m), which can hold a new member for minutes after another
# critical alert was notified, so it needs its own group with no wait.
echo "storage link push is its own prompt group"
storage_route="$(yq -o=json '.route.routes[] | select(.matchers[]? == "alertname = \"StorageLinkDown\"")' <"$work/alertmanager.yml")"
[[ "$(yq -r '.group_wait' <<<"$storage_route")" == "0s" ]] || fail "StorageLinkDown route has no group_wait of 0s: $storage_route"
[[ "$(yq -r '.group_by[0]' <<<"$storage_route")" == "..." ]] || fail "StorageLinkDown route is not its own group: $storage_route"
[[ "$(yq -r '.receiver' <<<"$storage_route")" == "home-assistant" ]] || fail "StorageLinkDown route does not push: $storage_route"
# The route has to be the one an alert reaches, not one below the catch-all push
# route, which would match first and send it back into the shared critical group.
matched="$(amtool config routes test --tree --config.file=/work/alertmanager.yml severity=critical alertname=StorageLinkDown)"
grep -qF '{alertname="StorageLinkDown"}  receiver: home-assistant' <<<"$matched" || fail "StorageLinkDown does not reach its own route:
$matched"
[[ "$(grep -c 'receiver: home-assistant' <<<"$matched")" == 1 ]] || fail "StorageLinkDown also reaches the shared push route:
$matched"
route "home-assistant" severity=warning alertname=PVEStoragePortRepaired host=pve-next repair=1700000000
# Two repairs must not share a notification: the route that takes them groups by every label.
grouping="$(yq -r '.route.routes[] | select(.matchers[]? == "alertname = \"PVEStoragePortRepaired\"") | .group_by[0]' <"$work/alertmanager.yml")"
[ "$grouping" = "..." ] || fail "PVEStoragePortRepaired is not grouped per alert: '$grouping'"
echo "storage port repairs are grouped per alert"

# A failing docs page has 15 minutes from the edit to the phone (HOO-1393), so
# its push must not wait in the shared warning group.
route "home-assistant" severity=warning alertname=DocsPageFailing page=1 version=2
docs_route="$(yq -o=json '.route.routes[] | select(.matchers[]? == "alertname = \"DocsPageFailing\"")' <"$work/alertmanager.yml")"
[[ "$(yq -r '.group_wait' <<<"$docs_route")" == "0s" ]] || fail "DocsPageFailing route has no group_wait of 0s: $docs_route"
[[ "$(yq -r '.group_by[0]' <<<"$docs_route")" == "..." ]] || fail "DocsPageFailing route is not its own group: $docs_route"
[[ "$(yq -r '.receiver' <<<"$docs_route")" == "home-assistant" ]] || fail "DocsPageFailing route does not push: $docs_route"
matched="$(amtool config routes test --tree --config.file=/work/alertmanager.yml severity=warning alertname=DocsPageFailing)"
grep -qF '{alertname="DocsPageFailing"}  receiver: home-assistant' <<<"$matched" || fail "DocsPageFailing does not reach its own route:
$matched"
[[ "$(grep -c 'receiver: home-assistant' <<<"$matched")" == 1 ]] || fail "DocsPageFailing also reaches the shared push route:
$matched"
echo "docs page push is its own prompt group"

# Render the Jira receiver's templates against a sample alert.
jira() { yq '.receivers[] | select(.name == "jira-incidents") | .jira_configs[0]' <"$work/alertmanager.yml"; }
render() {
  local expression="$1"
  amtool template render --template.glob=/dev/null --template.text="$(jira | yq -r "$expression")" \
    --template.data=/work/jira-alert-data.json
}
expect_contains() {
  local what="$1" haystack="$2" needle="$3"
  grep -qF -- "$needle" <<<"$haystack" || fail "$what does not contain: $needle
$haystack"
}

echo "jira summary"
summary="$(render '.summary.template')"
[[ "$summary" == "[TargetDown] hass is down" ]] || fail "summary was: $summary"

echo "jira priority"
priority="$(render '.priority')"
[[ "$priority" == "High" ]] || fail "priority was: $priority"

echo "jira labels"
for index in 0 1 2 3; do
  labels+="$(render ".labels[$index]")"$'\n'
done
expect_contains "labels" "$labels" "incident"
expect_contains "labels" "$labels" "TargetDown"
expect_contains "labels" "$labels" "alert-fp-60773b8b339d9395"

echo "jira description"
description="$(render '.description.template')"
expect_contains "description" "$description" "Scrape target hass is down."
expect_contains "description" "$description" "* *Alert:* TargetDown (warning)"
expect_contains "description" "$description" "* *Affected:* job hass instance hass.default.svc:8123"
expect_contains "description" "$description" "* *First seen:* 2026-11-17 13:49:11 UTC"
expect_contains "description" "$description" "[Grafana dashboard|https://grafana.smith-simms.family/dashboards?query=VictoriaMetrics]"
expect_contains "description" "$description" "https://grafana.smith-simms.family/explore?schemaVersion=1&panes="
expect_contains "description" "$description" "queryString=alertname%3D%22TargetDown%22"
expect_contains "description" "$description" "[Runbook|https://example.test/runbook]"
# The alert's own query link carries vmalert's generator URL, which holds raw JSON
# ({ } [ ] "). A bare ] ends the wiki link early and Jira shows the rest as text,
# so every one of those must come out percent-encoded, as one link.
query_link="$(grep -F "The alert's query in Grafana Explore" <<<"$description")"
[[ "$query_link" =~ ^\*\ \[The\ alert\'s\ query\ in\ Grafana\ Explore\|https://grafana\.smith-simms\.family/explore\?schemaVersion=1\&panes=[^][{}\"\|\ ]+\]$ ]] ||
  fail "the alert query link is not one well-formed wiki link: $query_link"
expect_contains "description" "$description" "panes=%7B%22p%22:%7B%22datasource%22:%22victoriametrics%22"
expect_contains "description" "$description" 'job="hass"'
# The log link opens VictoriaLogs from 15 minutes before first seen (13:34:11 UTC),
# with the query from the logs_query annotation.
expect_contains "description" "$description" "%22datasource%22%3A%22victorialogs%22"
expect_contains "description" "$description" "%22from%22%3A%221794922451000%22"
expect_contains "description" "$description" "%22expr%22%3A%22_stream%3A"

echo "alertmanager tests passed"
