#!/usr/bin/env bash
# Checks the one-off removal in infrastructure/base/onepassword-connect-removal
# in a throwaway kind cluster at Kubernetes 1.32, seeded with what the
# 1Password Connect release (chart connect-1.17.0) left in production: the
# chart's CRD, the operator's ServiceAccount, ClusterRole and ClusterRoleBinding,
# and 181 OnePasswordItems in default that each hold the operator's finalizer.
# The Job runs from the production overlay, as Flux applies it.
#
#   access       with the Job's own token: what it may do beyond a ServiceAccount
#                with no bindings (kubectl auth can-i --list) is exactly the grants
#                in README.md, and kubectl auth can-i for every verb on every
#                resource the API server lists, in two namespaces and across all,
#                answers yes only for those and for asking about its own access.
#   removed      the Job removes the leftovers. An inventory of every object before
#                and after differs by exactly them and the Job's own objects. A
#                Secret and a ConfigMap that items own stay, with their data, and
#                no longer name the items as owners. Every other Secret keeps its
#                resourceVersion. No object is labelled
#                app.kubernetes.io/instance=connect.
#   rerun        the Job runs again after a removal, and on a half-done state.
#   held-access  a finalizer that holds the ClusterRoleBinding stops the Job before
#                it changes any item or the CRD.
#   fail-closed  an item that also holds another controller's finalizer stops the
#                Job: the operator's access is gone, every item and the CRD stay.
#   terminating  an item whose deletion already started stops the Job, and the
#                Secret it owns stays.
#   by-hand      remove.sh with the Job's token, through a stand-in kubectl: an item
#                whose deletion starts between the check and its patch keeps its
#                finalizer and the Secret it owns stays, an item that gains a
#                finalizer after the check stops it before the CRD, an item
#                created after the items' delete stops it before the CRD, and a
#                refused CRD read fails it instead of reading as "gone".
#
# It makes a cluster of its own and deletes it on exit; RM_KEEP=1 keeps it.
# Needs docker, kind, kubectl, curl and jq.
#
#   verify.sh                   run the checks
#   RM_BREAK=<name> verify.sh   break the manifests first; the run must then fail
#                               (names: see apply_break below)
set -euo pipefail
# A failed read inside $(...) then stops that read, and a failed assignment from
# it stops the run, instead of reading as an empty answer.
shopt -s inherit_errexit
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
node_image=kindest/node:v1.32.2
onepassword_chart_version=1.17.0
operator=onepassword-connect-operator
crd=onepassworditems.onepassword.com
finalizer=onepassword.com/finalizer.secret
item_count=181
job=onepassword-connect-removal
job_sa=system:serviceaccount:default:onepassword-connect-removal
work=$(mktemp -d)
# A name of its own: the run deletes only the cluster it made.
cluster=rm-verify-$$
own_cluster=
export KUBECONFIG=$work/admin.kubeconfig

cleanup() {
  if [ -n "${RM_KEEP:-}" ]; then
    echo "kept: cluster $cluster, KUBECONFIG=$KUBECONFIG"
    return
  fi
  [ -z "$own_cluster" ] || kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail=0
pass=0
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: $1: expected $2, got $3"
  fi
}
check_has() { # check_has <name> <text> <output>: the output holds the text
  if grep -Fq -- "$2" <<<"$3"; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL: $1: expected a line with $2"
  fi
}

# --- manifests, optionally broken ------------------------------------------
# The production overlay and the base, copied so that a break changes the copy.
tree=$work/repo/infrastructure
mkdir -p "$tree/base" "$tree/production"
cp -r "$repo/infrastructure/base/onepassword-connect-removal" "$tree/base/"
rm -rf "$tree/base/onepassword-connect-removal/verify"
cp -r "$repo/infrastructure/production/onepassword-connect-removal" "$tree/production/"
manifests=$tree/base/onepassword-connect-removal
overlay=$tree/production/onepassword-connect-removal
script=$manifests/remove.sh
apply_break() {
  case "$1" in
  # Access: the role's names stop limiting what it may delete.
  wide-names) sed -i '0,/    resourceNames: \[onepassword-connect-operator\]/{//d}' "$manifests/rbac.yaml" ;;
  # Access: Secrets become readable.
  read-secrets)
    sed -i '/^    resources: \[onepassworditems\]$/{n;a\  - apiGroups: [""]\n    resources: [secrets]\n    verbs: [get, list, watch]
}' "$manifests/rbac.yaml"
    ;;
  # Script: every finalizer is removed, whoever owns it.
  strip-any-finalizer)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^  "\[\\"\$finalizer\\"\]") held=/  *) held=/; s/^  \[ "\$finalizers" = .* || continue$/  [ -n "$finalizers" ] || continue/; s/{"op":"test"[^}]*},//' "$script"
    ;;
  # Script: a second run fails on what the first one deleted.
  no-rerun) sed -i 's/ --ignore-not-found --wait=false$/ --wait=false/' "$script" ;;
  # Script: a delete that a finalizer holds counts as done.
  unconfirmed-deletes)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^  if \[ -n "\$left" \]; then$/  if false; then/' "$script"
    ;;
  # Script: a refused CRD read reads as a CRD that is gone.
  unchecked-crd-read)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i '/^present=\$(kubectl get crd/d; s/^if \[ -z "\$present" \]; then$/if [ -z "$(kubectl get crd "$crd" --ignore-not-found -o name)" ]; then/' "$script"
    ;;
  # Script: an item that holds a finalizer at the second read no longer stops
  # the run.
  no-recheck)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^  if \[ -n "\$finalizers" \]; then$/  if false; then/' "$script"
    ;;
  # Script: the items go with background propagation, and what they own with them.
  no-orphan) sed -i 's/ --cascade=orphan / /' "$script" ;;
  # Script: no delete of the items, and the read after it no longer stops the
  # run, so the CRD's deletion takes the items and what they own.
  crd-cascade)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i '/^kubectl delete onepassworditems /d; s/^if \[ -n "\$remaining" \]; then$/if false; then/' "$script"
    ;;
  # Script: an item left after the items' delete no longer stops the run, so
  # the CRD's deletion takes it.
  no-recount)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^if \[ -n "\$remaining" \]; then$/if false; then/' "$script"
    ;;
  # Script: an item whose deletion has started is patched like any other.
  no-terminating-check)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^  if \[ "\$deleting" != "deleting=" \]; then$/  if false; then/' "$script"
    ;;
  # Script: the patch no longer checks that the item is as the check read it.
  no-version-test) sed -i 's/{"op":"test"[^}]*},//' "$script" ;;
  "") ;;
  *) echo "unknown break $1" >&2; exit 2 ;;
  esac
}
apply_break "${RM_BREAK:-}"
if [ -n "${RM_BREAK:-}" ] && diff -rq --exclude=verify "$here/.." "$manifests" >/dev/null; then
  echo "break ${RM_BREAK} changed nothing" >&2
  exit 2
fi

# --- cluster ---------------------------------------------------------------
if ! kind create cluster --name "$cluster" --image "$node_image" --kubeconfig "$KUBECONFIG" --wait 2m >"$work/kind.log" 2>&1; then
  cat "$work/kind.log" >&2
  exit 1
fi
own_cluster=1
curl -sSfL --max-time 300 "https://raw.githubusercontent.com/1Password/connect-helm-charts/connect-$onepassword_chart_version/charts/connect/crds/onepassworditem-crd.yaml" -o "$work/onepassworditem-crd.yaml"

# The leftovers, in the shape production stores them. The ClusterRole's rules are
# the chart's. Items are numbered; production's names and vault are not copied.
seed() { # seed [no-access]: no-access leaves out the ServiceAccount, ClusterRole and binding
  kubectl apply --server-side -f "$work/onepassworditem-crd.yaml" >/dev/null
  kubectl wait --for=condition=established "crd/$crd" --timeout=60s >/dev/null
  if [ "${1:-}" != no-access ]; then
    local meta="
  labels:
    app.kubernetes.io/instance: connect
    app.kubernetes.io/managed-by: Helm
    app.kubernetes.io/name: connect
    app.kubernetes.io/version: 1.7.3
    helm.sh/chart: connect-1.17.0
  annotations:
    meta.helm.sh/release-name: connect
    meta.helm.sh/release-namespace: default"
    kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: ServiceAccount
metadata:
  name: $operator
  namespace: default$meta
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: $operator$meta
rules:
  - apiGroups: [""]
    resources: [pods, services, services/finalizers, endpoints, persistentvolumeclaims, events, configmaps, secrets, namespaces]
    verbs: [create, delete, get, list, patch, update, watch]
  - apiGroups: [apps]
    resources: [deployments, daemonsets, replicasets, statefulsets]
    verbs: [create, delete, get, list, patch, update, watch]
  - apiGroups: [monitoring.coreos.com]
    resources: [servicemonitors]
    verbs: [get, create]
  - apiGroups: [apps]
    resourceNames: [$operator]
    resources: [deployments/finalizers]
    verbs: [update]
  - apiGroups: [""]
    resources: [pods]
    verbs: [get]
  - apiGroups: [apps]
    resources: [replicasets, deployments]
    verbs: [get]
  - apiGroups: [onepassword.com]
    resources: ["*"]
    verbs: [create, delete, get, list, patch, update, watch]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: $operator$meta
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: $operator
subjects:
  - kind: ServiceAccount
    name: $operator
    namespace: default
EOF
  fi
  for i in $(seq -w 1 "$item_count"); do
    printf '%s\n' --- "apiVersion: onepassword.com/v1" "kind: OnePasswordItem" "metadata:" \
      "  name: item-$i" "  namespace: default" "  finalizers: [$finalizer]" \
      "spec:" "  itemPath: vaults/fixture-vault/items/item-$i"
  done | kubectl apply -f - >/dev/null
  kubectl get onepassworditems -n default -o json |
    jq '.items[] |= (.status = {conditions: [{type: "Ready", status: "True", lastTransitionTime: "2025-03-03T20:10:10Z"}]})' |
    kubectl replace --subresource=status -f - >/dev/null
}

# Back to a cluster without the CRD, the items or the operator's access.
reset() {
  local present items item
  present=$(kubectl get crd "$crd" --ignore-not-found -o name)
  if [ -n "$present" ]; then
    items=$(kubectl get onepassworditems -n default -o name)
    for item in $items; do
      kubectl patch "$item" -n default --type merge -p '{"metadata":{"finalizers":null}}' >/dev/null
    done
    kubectl delete crd "$crd" --timeout=2m >/dev/null
  fi
  kubectl delete clusterrolebinding,clusterrole "$operator" --ignore-not-found >/dev/null
  kubectl delete serviceaccount "$operator" -n default --ignore-not-found >/dev/null
}

# (Re)creates the Job from the production overlay as Flux does, waits until it
# completes or fails, and sets job_state and job_log.
run_job() { # run_job <label>
  local conditions
  kubectl delete job "$job" --ignore-not-found --cascade=foreground >/dev/null
  kubectl apply -k "$overlay" >/dev/null
  job_state=""
  for _ in $(seq 300); do
    conditions=$(kubectl get job "$job" -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{" "}{end}')
    case " $conditions " in
    *" Complete "*) job_state=Complete; break ;;
    *" Failed "*) job_state=Failed; break ;;
    esac
    sleep 1
  done
  job_log=$(kubectl logs "job/$job" --all-containers)
  {
    echo "--- job log ($1): ${job_state:-no result after 300s}"
    awk '{ print "    " $0 }' <<<"$job_log"
  } >&2
}

# Runs remove.sh with the Job's token and the kubectl found first in the given
# folder, and sets script_rc and script_out.
run_script() { # run_script <label> <folder>
  script_out=$(PATH="$2:$PATH" KUBECONFIG="$job_kubeconfig" sh "$script" 2>&1) && script_rc=0 || script_rc=$?
  {
    echo "--- remove.sh ($1): exit $script_rc"
    awk '{ print "    " $0 }' <<<"$script_out"
  } >&2
}

# Every object as kind, namespace, name, uid and resourceVersion. Events record
# what happened and come and go on their own, so they are left out.
inventory() {
  local kinds kind json
  kinds=$(kubectl api-resources --verbs=list -o name)
  for kind in $kinds; do
    case "$kind" in events | events.events.k8s.io) continue ;; esac
    json=$(kubectl get "$kind" -A -o json)
    jq -r --arg k "$kind" '.items[] | [$k, (.metadata.namespace // "-"), .metadata.name, .metadata.uid, .metadata.resourceVersion] | @tsv' <<<"$json"
  done | sort
}

labelled_connect() {
  local kinds kind
  kinds=$(kubectl api-resources --verbs=list -o name)
  for kind in $kinds; do
    kubectl get "$kind" -A -l app.kubernetes.io/instance=connect -o name
  done
}

finalizers_of() { # finalizers_of <item>
  kubectl get onepassworditem "$1" -n default -o jsonpath='{.metadata.finalizers}'
}

count_items_with() { # count_items_with <finalizers as JSON>: items holding exactly those
  local json
  json=$(kubectl get onepassworditems -n default -o json)
  jq --argjson f "$1" '[.items[] | select(.metadata.finalizers == $f)] | length' <<<"$json"
}
held_only=$(jq -cn --arg f "$finalizer" '[$f]')

crd_state() { # the CRD's name, and "deleting" once its deletion has started
  kubectl get crd "$crd" --ignore-not-found -o jsonpath='{.metadata.name}{.metadata.deletionTimestamp}' |
    sed 's/[0-9]\{4\}-.*$/ deleting/'
}

# Expected after a stop: the CRD whole, and every item as seeded but the ones named.
check_untouched() { # check_untouched <label> <items not holding only the operator's finalizer>
  check "$1: CRD kept, not deleting" "$crd" "$(crd_state)"
  check "$1: items kept" "$item_count" "$(kubectl get onepassworditems -n default -o name | wc -l)"
  check "$1: items holding only the operator's finalizer" "$((item_count - $2))" "$(count_items_with "$held_only")"
}

# --- access ----------------------------------------------------------------
# Asked with a token of the Job's own ServiceAccount. The expected answers are
# written from README.md, not read from the roles: get and delete of the three
# operator objects and the CRD by name, list and watch of the CRD by name (kubectl
# watches it to wait for its deletion), get, list, watch, patch and delete of
# OnePasswordItems, and nothing else.
kubectl apply -f "$manifests/rbac.yaml" >/dev/null
kubectl create serviceaccount rm-baseline -n default >/dev/null
seed
server=$(kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d >"$work/ca.crt"
token_kubeconfig() { # token_kubeconfig <serviceaccount in default> <file>
  local token
  token=$(kubectl create token "$1" -n default)
  kubectl --kubeconfig "$2" config set-cluster t --server "$server" --certificate-authority "$work/ca.crt" --embed-certs >/dev/null
  kubectl --kubeconfig "$2" config set-credentials sa --token "$token" >/dev/null
  kubectl --kubeconfig "$2" config set-context t --cluster t --user sa >/dev/null
  kubectl --kubeconfig "$2" config use-context t >/dev/null
}
job_kubeconfig=$work/job.kubeconfig
baseline_kubeconfig=$work/baseline.kubeconfig
token_kubeconfig onepassword-connect-removal "$job_kubeconfig"
token_kubeconfig rm-baseline "$baseline_kubeconfig"
check "token is the Job's ServiceAccount" "$job_sa" \
  "$(kubectl --kubeconfig "$job_kubeconfig" auth whoami -o jsonpath='{.status.userInfo.username}')"

# Every grant the API server holds for an identity in a namespace, one per line.
rules() { # rules <kubeconfig> <namespace>
  local list
  list=$(kubectl --kubeconfig "$1" auth can-i --list -n "$2")
  awk 'NR > 1 { $1 = $1; print }' <<<"$list" | sort
}
expected_rules() { # expected_rules <namespace>: the grants beyond no bindings
  {
    echo "clusterrolebindings.rbac.authorization.k8s.io [] [$operator] [get delete]"
    echo "clusterroles.rbac.authorization.k8s.io [] [$operator] [get delete]"
    echo "customresourcedefinitions.apiextensions.k8s.io [] [$crd] [get list watch delete]"
    echo "$crd [] [] [get list watch patch delete]"
    [ "$1" != default ] || echo "serviceaccounts [] [$operator] [get delete]"
  } | sort
}
for ns in default kube-system; do
  job_rules=$(rules "$job_kubeconfig" "$ns")
  baseline_rules=$(rules "$baseline_kubeconfig" "$ns")
  check "grants beyond no bindings, -n $ns" "$(expected_rules "$ns")" "$(comm -13 <(echo "$baseline_rules") <(echo "$job_rules"))"
  check "grants of no bindings all kept, -n $ns" "" "$(comm -23 <(echo "$baseline_rules") <(echo "$job_rules"))"
done

can() { kubectl --kubeconfig "$job_kubeconfig" auth can-i "$@" 2>/dev/null || true; }
verbs=(get list watch create update patch delete deletecollection)
expected_unnamed() { # <resource> <verb>
  case "$1:$2" in
  "$crd:get" | "$crd:list" | "$crd:watch" | "$crd:patch" | "$crd:delete") echo yes ;;
  # Every authenticated user may ask about its own access (system:basic-user).
  selfsubjectreviews.authentication.k8s.io:create) echo yes ;;
  selfsubjectaccessreviews.authorization.k8s.io:create) echo yes ;;
  selfsubjectrulesreviews.authorization.k8s.io:create) echo yes ;;
  *) echo no ;;
  esac
}
resource_list=$(kubectl api-resources -o name)
namespaced_resources=$(kubectl api-resources --namespaced=true -o name)
check "discovery lists $crd as namespaced" yes \
  "$(grep -Fxq "$crd" <<<"$resource_list" && grep -Fxq "$crd" <<<"$namespaced_resources" && echo yes || echo no)"
asks=0
for resource in $resource_list; do
  for verb in "${verbs[@]}"; do
    if grep -Fxq "$resource" <<<"$namespaced_resources"; then
      for scope in "-n default" "-n kube-system" "--all-namespaces"; do
        # shellcheck disable=SC2086  # scope is a flag and maybe its value
        check "can-i $verb $resource $scope" "$(expected_unnamed "$resource" "$verb")" "$(can "$verb" "$resource" $scope)"
        asks=$((asks + 1))
      done
    else
      check "can-i $verb $resource" "$(expected_unnamed "$resource" "$verb")" "$(can "$verb" "$resource")"
      asks=$((asks + 1))
    fi
  done
done
expected_named() { # <namespace/resource/name or resource/name> <verb>
  case "$1:$2" in
  "clusterrolebindings/$operator:get" | "clusterrolebindings/$operator:delete") echo yes ;;
  "clusterroles/$operator:get" | "clusterroles/$operator:delete") echo yes ;;
  "customresourcedefinitions/$crd:get" | "customresourcedefinitions/$crd:list") echo yes ;;
  "customresourcedefinitions/$crd:watch" | "customresourcedefinitions/$crd:delete") echo yes ;;
  "default/serviceaccounts/$operator:get" | "default/serviceaccounts/$operator:delete") echo yes ;;
  "default/onepassworditems/item-001:get" | "default/onepassworditems/item-001:list") echo yes ;;
  "default/onepassworditems/item-001:watch" | "default/onepassworditems/item-001:patch") echo yes ;;
  "default/onepassworditems/item-001:delete") echo yes ;;
  *) echo no ;;
  esac
}
for target in "clusterrolebindings/$operator" clusterrolebindings/cluster-admin \
  "clusterroles/$operator" clusterroles/cluster-admin \
  "customresourcedefinitions/$crd" customresourcedefinitions/widgets.example.com; do
  for verb in "${verbs[@]}"; do
    check "can-i $verb $target" "$(expected_named "$target" "$verb")" "$(can "$verb" "$target")"
    asks=$((asks + 1))
  done
done
for target in "default/serviceaccounts/$operator" default/serviceaccounts/default \
  "kube-system/serviceaccounts/$operator" default/onepassworditems/item-001 \
  default/secrets/item-007 kube-system/secrets/item-007; do
  for verb in "${verbs[@]}"; do
    check "can-i $verb $target" "$(expected_named "$target" "$verb")" "$(can "$verb" "${target#*/}" -n "${target%%/*}")"
    asks=$((asks + 1))
  done
done
for ask in "impersonate serviceaccounts" "impersonate users" "impersonate groups" \
  "escalate clusterroles" "bind clusterroles" "escalate roles" "bind roles" \
  "create pods --subresource=exec -n default" "get nodes --subresource=proxy" \
  "create serviceaccounts/token -n default" "get secrets -A"; do
  # shellcheck disable=SC2086  # each ask is a verb, a resource and maybe flags
  check "can-i $ask" no "$(can $ask)"
  asks=$((asks + 1))
done
echo "access: $asks asks over $(wc -w <<<"$resource_list") resources; $pass passed, $fail failed"

# --- removed -----------------------------------------------------------------
# Secrets named like two items, as in production: one owned by another object,
# one unowned. Production's owner is a SealedSecret; a ConfigMap stands in.
kubectl create configmap item-owner -n default >/dev/null
owner_uid=$(kubectl get configmap item-owner -n default -o jsonpath='{.metadata.uid}')
kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: item-007
  namespace: default
  ownerReferences:
    - {apiVersion: v1, kind: ConfigMap, name: item-owner, uid: $owner_uid}
stringData: {password: fixture}
---
apiVersion: v1
kind: Secret
metadata:
  name: item-042
  namespace: default
stringData: {password: fixture}
EOF
# What the operator made for an item: a Secret named like it that names the item
# as its owner. Production has none today. The ConfigMap shows that the same
# holds for an object of any kind.
item_uid() { kubectl get onepassworditem "$1" -n default -o jsonpath='{.metadata.uid}'; }
uid_011=$(item_uid item-011)
uid_012=$(item_uid item-012)
kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: item-011
  namespace: default
  ownerReferences:
    - {apiVersion: onepassword.com/v1, kind: OnePasswordItem, name: item-011, uid: $uid_011}
stringData: {password: fixture}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: item-012
  namespace: default
  ownerReferences:
    - {apiVersion: onepassword.com/v1, kind: OnePasswordItem, name: item-012, uid: $uid_012}
data: {setting: fixture}
EOF
owned_state() { # owned_state <kind> <name>: its uid, its data and the items it names as owners
  local json
  json=$(kubectl get "$1" "$2" -n default -o json)
  jq -c '[.metadata.uid, .data, [.metadata.ownerReferences // [] | .[] | select(.kind == "OnePasswordItem") | .name]]' <<<"$json"
}
secret_011_before=$(owned_state secret item-011)
configmap_012_before=$(owned_state configmap item-012)
check "Secret item-011 seeded with its item as owner" '["item-011"]' "$(jq -c '.[2]' <<<"$secret_011_before")"
before=$(inventory)
check "items seeded" "$item_count" "$(awk -F'\t' -v k="$crd" '$1 == k' <<<"$before" | wc -l)"
run_job first
check "first run" Complete "$job_state"
after=$(inventory)
removed=$(comm -23 <(cut -f1-4 <<<"$before" | sort) <(cut -f1-4 <<<"$after" | sort) | cut -f1-3)
expected_removed=$(
  {
    printf 'apiservices.apiregistration.k8s.io\t-\tv1.onepassword.com\n'
    printf 'clusterrolebindings.rbac.authorization.k8s.io\t-\t%s\n' "$operator"
    printf 'clusterroles.rbac.authorization.k8s.io\t-\t%s\n' "$operator"
    printf 'customresourcedefinitions.apiextensions.k8s.io\t-\t%s\n' "$crd"
    for i in $(seq -w 1 "$item_count"); do printf '%s\tdefault\titem-%s\n' "$crd" "$i"; done
    printf 'serviceaccounts\tdefault\t%s\n' "$operator"
  } | sort
)
check "objects removed" "$(wc -l <<<"$expected_removed") objects: $(md5sum <<<"$expected_removed")" \
  "$(wc -l <<<"$removed") objects: $(md5sum <<<"$removed")"
[ "$removed" = "$expected_removed" ] || diff <(echo "$expected_removed") <(echo "$removed") | sed 's/^/    /' || true
# The only new objects are the Job's own: its ConfigMap (with kustomize's hash
# suffix), the Job and its pod.
added=$(comm -13 <(cut -f1-4 <<<"$before" | sort) <(cut -f1-4 <<<"$after" | sort) | cut -f1-3 |
  sed -E "s/\t($job)-[a-z0-9]+$/\t\1-<suffix>/" | sort)
expected_added=$(printf 'configmaps\tdefault\t%s-<suffix>\njobs.batch\tdefault\t%s\npods\tdefault\t%s-<suffix>\n' "$job" "$job" "$job" | sort)
check "objects added" "$expected_added" "$added"
# The garbage collector takes the item out of their owner references, which
# changes their resourceVersion and nothing else.
check "Secret item-011 kept with its data, owned by no item" "$(jq -c '.[2] = []' <<<"$secret_011_before")" \
  "$(owned_state secret item-011)"
check "ConfigMap item-012 kept with its data, owned by no item" "$(jq -c '.[2] = []' <<<"$configmap_012_before")" \
  "$(owned_state configmap item-012)"
secrets_of() { awk -F'\t' '$1 == "secrets" && $3 != "item-011"' <<<"$1"; }
check "Secrets seen" yes "$([ -n "$(secrets_of "$before")" ] && echo yes || echo no)"
check "every other Secret unchanged" "$(secrets_of "$before")" "$(secrets_of "$after")"
check "Secret item-007 kept" item-007 "$(kubectl get secret item-007 -n default -o jsonpath='{.metadata.name}')"
check "Secret item-042 kept" item-042 "$(kubectl get secret item-042 -n default -o jsonpath='{.metadata.name}')"
labelled=$(labelled_connect)
check "nothing labelled app.kubernetes.io/instance=connect" "" "$labelled"
echo "removed: $(wc -l <<<"$removed") objects gone; $pass passed, $fail failed so far"

# --- rerun -------------------------------------------------------------------
run_job rerun
check "second run after a removal" Complete "$job_state"
check_has "second run finds nothing to remove" "$crd is gone; nothing left to remove" "$job_log"
seed no-access
for i in $(seq -w 1 2 "$item_count"); do
  kubectl patch onepassworditem "item-$i" -n default --type json \
    -p '[{"op":"remove","path":"/metadata/finalizers"}]' >/dev/null
done
run_job half-done
check "run on a half-done state" Complete "$job_state"
check "CRD gone after the half-done run" "" "$(crd_state)"
echo "rerun: $pass passed, $fail failed so far"

# --- held-access -------------------------------------------------------------
seed
kubectl patch clusterrolebinding "$operator" --type merge -p '{"metadata":{"finalizers":["example.com/hold"]}}' >/dev/null
run_job held-access
check "run with a held binding" Failed "$job_state"
check_has "log names the held binding" "clusterrolebinding.rbac.authorization.k8s.io/$operator is still there after its delete" "$job_log"
check_untouched held-access 0
kubectl patch clusterrolebinding "$operator" --type json -p '[{"op":"remove","path":"/metadata/finalizers"}]' >/dev/null
echo "held-access: $pass passed, $fail failed so far"

# --- fail-closed -------------------------------------------------------------
reset
seed
kubectl patch onepassworditem item-090 -n default --type json \
  -p '[{"op":"add","path":"/metadata/finalizers/-","value":"example.com/keep"}]' >/dev/null
run_job fail-closed
check "run with another controller's finalizer" Failed "$job_state"
check_has "log names item-090" \
  "OnePasswordItem default/item-090 has finalizers [\"$finalizer\",\"example.com/keep\"]; leaving every item and the CRD as they are" "$job_log"
access_left=$(kubectl get clusterrolebinding,clusterrole "$operator" --ignore-not-found -o name)
access_left+=$(kubectl get serviceaccount "$operator" -n default --ignore-not-found -o name)
check "fail-closed: the operator's access is gone" "" "$access_left"
check_untouched fail-closed 1
check "item-090 keeps both finalizers" "[\"$finalizer\",\"example.com/keep\"]" "$(finalizers_of item-090)"
echo "fail-closed: $pass passed, $fail failed so far"

# --- terminating -------------------------------------------------------------
owned_secret() { # owned_secret <item>: a Secret of the same name that names the item as owner
  local uid
  uid=$(item_uid "$1")
  kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: $1
  namespace: default
  ownerReferences:
    - {apiVersion: onepassword.com/v1, kind: OnePasswordItem, name: $1, uid: $uid}
stringData: {password: fixture}
EOF
}

# An item whose deletion started with background propagation, which the
# operator's finalizer holds, and a Secret that names it as owner.
reset
seed
owned_secret item-020
kubectl delete onepassworditem item-020 -n default --cascade=background --wait=false >/dev/null
run_job terminating
check "run with an item already being deleted" Failed "$job_state"
check_has "log names item-020" \
  "OnePasswordItem default/item-020 is already being deleted; leaving every item and the CRD as they are" "$job_log"
check_untouched terminating 0
check "terminating: Secret item-020 kept, owned by item-020" '["item-020"]' "$(owned_state secret item-020 | jq -c '.[2]')"
echo "terminating: $pass passed, $fail failed so far"

# --- by-hand -----------------------------------------------------------------
# remove.sh with the Job's token, through stand-ins for kubectl that change the
# answer of one call, as the cluster could between two of the script's calls.
real_kubectl=$(command -v kubectl)
# The change leaves the finalizers as they were, so only the resourceVersion
# test in the patch can catch it.
early=$work/early
mkdir -p "$early"
cat >"$early/kubectl" <<EOF
#!/usr/bin/env bash
# Right before the script's first item patch, someone starts the deletion of
# item-030 with background propagation.
if [ "\$1" = patch ] && [ ! -e "$early/done" ]; then
  touch "$early/done"
  "$real_kubectl" --kubeconfig "$KUBECONFIG" delete onepassworditem item-030 -n default \\
    --cascade=background --wait=false >/dev/null
fi
exec "$real_kubectl" "\$@"
EOF
late=$work/late
mkdir -p "$late"
cat >"$late/kubectl" <<EOF
#!/usr/bin/env bash
# After the script's first item patch, another controller adds its finalizer to
# that item.
"$real_kubectl" "\$@" || exit
if [ "\$1" = patch ] && [ ! -e "$late/done" ]; then
  touch "$late/done"
  "$real_kubectl" --kubeconfig "$KUBECONFIG" patch onepassworditem "\$3" -n default --type json \\
    -p '[{"op":"add","path":"/metadata/finalizers","value":["example.com/late"]}]' >/dev/null
fi
EOF
late_item=$work/late-item
mkdir -p "$late_item"
cat >"$late_item/kubectl" <<EOF
#!/usr/bin/env bash
# Right after the script deletes the items, something creates another one.
"$real_kubectl" "\$@" || exit
if [ "\$1 \$2" = "delete onepassworditems" ]; then
  printf '%s\n' "apiVersion: onepassword.com/v1" "kind: OnePasswordItem" "metadata:" \\
    "  name: item-late" "  namespace: default" "spec:" "  itemPath: vaults/fixture-vault/items/item-late" |
    "$real_kubectl" --kubeconfig "$KUBECONFIG" apply -f - >/dev/null
fi
EOF
refuse=$work/refuse
mkdir -p "$refuse"
cat >"$refuse/kubectl" <<EOF
#!/usr/bin/env bash
# Refuses the CRD read with what the API server answers an identity without get on it.
if [ "\$1 \$2" = "get crd" ]; then
  echo "Error from server (Forbidden): customresourcedefinitions.apiextensions.k8s.io \"\$3\" is forbidden" >&2
  exit 1
fi
exec "$real_kubectl" "\$@"
EOF
chmod +x "$early/kubectl" "$late/kubectl" "$late_item/kubectl" "$refuse/kubectl"

reset
seed
owned_secret item-030
run_script changed-before-patch "$early"
check "run with an item changed before its patch" 1 "$script_rc"
check "changed-before-patch: CRD kept, not deleting" "$crd" "$(crd_state)"
check "changed-before-patch: items kept" "$item_count" "$(kubectl get onepassworditems -n default -o name | wc -l)"
check "changed-before-patch: item-030 being deleted, held by the operator's finalizer" "$finalizer deleting" \
  "$(kubectl get onepassworditem item-030 -n default -o jsonpath='{.metadata.finalizers[*]}{" "}{.metadata.deletionTimestamp}' |
    sed 's/[0-9]\{4\}-.*$/deleting/')"
check "changed-before-patch: Secret item-030 kept, owned by item-030" '["item-030"]' "$(owned_state secret item-030 | jq -c '.[2]')"

reset
seed
run_script late-finalizer "$late"
check "run with a finalizer added after the check" 1 "$script_rc"
check_has "remove.sh names the late finalizer" 'has finalizers ["example.com/late"]; leaving the CRD in place' "$script_out"
check "late-finalizer: CRD kept, not deleting" "$crd" "$(crd_state)"
check "late-finalizer: items kept" "$item_count" "$(kubectl get onepassworditems -n default -o name | wc -l)"
check "late-finalizer: the item holds the late finalizer" 1 "$(count_items_with '["example.com/late"]')"

reset
seed
run_script late-item "$late_item"
check "run with an item created after the items' delete" 1 "$script_rc"
check_has "remove.sh names the late item" "default item-late" "$script_out"
check_has "remove.sh leaves the CRD" "OnePasswordItems are still there after their delete; leaving the CRD in place:" "$script_out"
check "late-item: CRD kept, not deleting" "$crd" "$(crd_state)"
check "late-item: only the late item left" "onepassworditem.onepassword.com/item-late" "$(kubectl get onepassworditems -n default -o name)"

reset
seed
run_script refused-crd-read "$refuse"
check "run with a refused CRD read" 1 "$script_rc"
check "refused-crd-read: no claim that the CRD is gone" "" "$(grep -F 'nothing left to remove' <<<"$script_out" || true)"
check_untouched refused-crd-read 0
echo "by-hand: $pass passed, $fail failed so far"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
