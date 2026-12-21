#!/usr/bin/env bash
# Checks the one-off removal in infrastructure/base/onepassword-connect-removal
# in a throwaway kind cluster at Kubernetes 1.32, seeded with what the
# 1Password Connect release (chart connect-1.17.0) left in production: the
# chart's CRD, the operator's ServiceAccount, ClusterRole and ClusterRoleBinding,
# and 181 OnePasswordItems in default that each hold the operator's finalizer.
#
#   access     kubectl auth can-i as the Job's ServiceAccount for every verb on
#              every resource the API server lists, in two namespaces, and asks
#              by name for each leftover and for objects next to them.
#   removed    the Job removes the leftovers. An inventory of every object before
#              and after differs only by them, and every Secret keeps its
#              resourceVersion. No object is labelled app.kubernetes.io/instance=connect.
#   rerun      the Job runs again after a removal, and on a half-done state.
#   fail-closed an item that also holds another controller's finalizer stops the
#              Job before it changes any item or the CRD.
#
# It deletes the cluster on exit. Needs docker, kind, kubectl, curl and jq.
#
#   verify.sh                   run the checks
#   RM_BREAK=<name> verify.sh   break the manifests first; the run must then fail
#                               (names: see apply_break below)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
base=$here/..
cluster=${RM_CLUSTER:-rm-verify}
node_image=kindest/node:v1.32.2
onepassword_chart_version=1.17.0
operator=onepassword-connect-operator
crd=onepassworditems.onepassword.com
finalizer=onepassword.com/finalizer.secret
item_count=181
job=onepassword-connect-removal
job_sa=system:serviceaccount:default:onepassword-connect-removal
work=$(mktemp -d)
export KUBECONFIG=$work/admin.kubeconfig

cleanup() {
  [ -n "${RM_KEEP:-}" ] || kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
  [ -n "${RM_KEEP:-}" ] && { echo "kept: KUBECONFIG=$KUBECONFIG"; return; }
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

# --- manifests, optionally broken ------------------------------------------
manifests=$work/removal
cp -r "$base" "$manifests"
rm -rf "$manifests/verify"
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
    sed -i 's/^    exit 1$/    :/; s/^  \[ "\$finalizers" = .* || continue$/  :/; s/{"op":"test"[^}]*},//' "$manifests/remove.sh"
    ;;
  # Script: a second run fails on what the first one deleted.
  no-rerun)
    # shellcheck disable=SC2016  # the script's own variables, matched as text
    sed -i 's/^kubectl delete clusterrolebinding "\$operator" --ignore-not-found/kubectl delete clusterrolebinding "$operator"/' "$manifests/remove.sh"
    ;;
  "") ;;
  *) echo "unknown break $1" >&2; exit 2 ;;
  esac
}
apply_break "${RM_BREAK:-}"
if [ -n "${RM_BREAK:-}" ] && diff -rq --exclude=verify "$base" "$manifests" >/dev/null; then
  echo "break ${RM_BREAK} changed nothing" >&2
  exit 2
fi

# --- cluster ---------------------------------------------------------------
kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
kind create cluster --name "$cluster" --image "$node_image" --kubeconfig "$KUBECONFIG" --wait 2m >/dev/null 2>&1
curl -sSfL "https://raw.githubusercontent.com/1Password/connect-helm-charts/connect-$onepassword_chart_version/charts/connect/crds/onepassworditem-crd.yaml" -o "$work/onepassworditem-crd.yaml"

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

# (Re)creates the Job as Flux does and waits until it completes or fails.
run_job() { # run_job <label>; prints the Job's final condition
  kubectl delete job "$job" --ignore-not-found --cascade=foreground >/dev/null
  kubectl apply -k "$manifests" >/dev/null
  local state=""
  for _ in $(seq 300); do
    state=$(kubectl get job "$job" -o jsonpath='{range .status.conditions[?(@.status=="True")]}{.type}{" "}{end}')
    case " $state " in
    *" Complete "*) state=Complete; break ;;
    *" Failed "*) state=Failed; break ;;
    esac
    sleep 1
  done
  {
    echo "--- job log ($1): $state"
    kubectl logs "job/$job" --all-containers 2>&1 | sed 's/^/    /'
  } >&2
  echo "$state"
}

listable_kinds() { kubectl api-resources --verbs=list -o name | sort; }

inventory() { # every object: kind namespace name uid resourceVersion
  local kind json
  for kind in $(listable_kinds); do
    json=$(kubectl get "$kind" -A -o json 2>/dev/null) || { echo "cannot list $kind" >&2; exit 1; }
    jq -r --arg k "$kind" '.items[] | [$k, (.metadata.namespace // "-"), .metadata.name, .metadata.uid, .metadata.resourceVersion] | @tsv' <<<"$json"
  done | sort
}

labelled_connect() {
  local kind
  for kind in $(listable_kinds); do
    kubectl get "$kind" -A -l app.kubernetes.io/instance=connect -o name 2>/dev/null
  done
}

finalizers_of() { # finalizers_of <item>
  kubectl get onepassworditem "$1" -n default -o jsonpath='{.metadata.finalizers}'
}

# --- access ----------------------------------------------------------------
# Asked with a token of the Job's own ServiceAccount. The expected answers are
# written from the rule, not read from the roles: get and delete of the four
# leftovers by name, get, list and patch of OnePasswordItems, and nothing else.
kubectl apply -f "$manifests/rbac.yaml" >/dev/null
seed
token=$(kubectl create token onepassword-connect-removal -n default)
server=$(kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d >"$work/ca.crt"
job_kubeconfig=$work/job.kubeconfig
kubectl --kubeconfig "$job_kubeconfig" config set-cluster t --server "$server" --certificate-authority "$work/ca.crt" --embed-certs >/dev/null
kubectl --kubeconfig "$job_kubeconfig" config set-credentials job --token "$token" >/dev/null
kubectl --kubeconfig "$job_kubeconfig" config set-context t --cluster t --user job >/dev/null
kubectl --kubeconfig "$job_kubeconfig" config use-context t >/dev/null
check "token is the Job's ServiceAccount" "$job_sa" \
  "$(kubectl --kubeconfig "$job_kubeconfig" auth whoami -o jsonpath='{.status.userInfo.username}')"
can() { kubectl --kubeconfig "$job_kubeconfig" auth can-i "$@" 2>/dev/null || true; }
verbs=(get list watch create update patch delete deletecollection)
expected_unnamed() { # <resource> <verb>
  case "$1:$2" in
  "$crd:get" | "$crd:list" | "$crd:patch") echo yes ;;
  *) echo no ;;
  esac
}
# Resources with a get verb. Review kinds such as tokenreviews only take create,
# and every authenticated user may create the self-review ones.
resource_list=$(kubectl api-resources --verbs=get -o name)
namespaced_resources=$(kubectl api-resources --namespaced=true -o name)
check "discovery lists $crd as namespaced" yes \
  "$(grep -Fxq "$crd" <<<"$resource_list" && grep -Fxq "$crd" <<<"$namespaced_resources" && echo yes || echo no)"
asks=0
for resource in $resource_list; do
  for verb in "${verbs[@]}"; do
    if grep -Fxq "$resource" <<<"$namespaced_resources"; then
      for ns in default kube-system; do
        check "can-i $verb $resource -n $ns" "$(expected_unnamed "$resource" "$verb")" "$(can "$verb" "$resource" -n "$ns")"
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
  "default/onepassworditems/item-001:patch") echo yes ;;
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
before=$(inventory)
check "items seeded" "$item_count" "$(grep -c "^$crd	default	item-" <<<"$before" || true)"
check "first run" Complete "$(run_job first)"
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
check "every Secret unchanged" "$(grep '^secrets	' <<<"$before")" "$(grep '^secrets	' <<<"$after")"
check "Secret item-007 kept" item-007 "$(kubectl get secret item-007 -n default -o jsonpath='{.metadata.name}')"
check "Secret item-042 kept" item-042 "$(kubectl get secret item-042 -n default -o jsonpath='{.metadata.name}')"
check "nothing labelled app.kubernetes.io/instance=connect" "" "$(labelled_connect)"
echo "removed: $(wc -l <<<"$removed") objects gone; $pass passed, $fail failed so far"

# --- rerun -------------------------------------------------------------------
check "second run after a removal" Complete "$(run_job rerun)"
seed no-access
for i in $(seq -w 1 2 "$item_count"); do
  kubectl patch onepassworditem "item-$i" -n default --type json \
    -p '[{"op":"remove","path":"/metadata/finalizers"}]' >/dev/null
done
check "run on a half-done state" Complete "$(run_job half-done)"
check "CRD gone after the half-done run" "" "$(kubectl get crd "$crd" --ignore-not-found -o name)"
echo "rerun: $pass passed, $fail failed so far"

# --- fail-closed -------------------------------------------------------------
seed
kubectl patch onepassworditem item-090 -n default --type json \
  -p '[{"op":"add","path":"/metadata/finalizers/-","value":"example.com/keep"}]' >/dev/null
check "run with another controller's finalizer" Failed "$(run_job fail-closed)"
check "CRD kept" "customresourcedefinition.apiextensions.k8s.io/$crd" "$(kubectl get crd "$crd" --ignore-not-found -o name)"
check "CRD not deleting" "" "$(kubectl get crd "$crd" -o jsonpath='{.metadata.deletionTimestamp}')"
check "items kept" "$item_count" "$(kubectl get onepassworditems -n default -o name | wc -l)"
check "item-090 keeps both finalizers" "[\"$finalizer\",\"example.com/keep\"]" "$(finalizers_of item-090)"
held=$(kubectl get onepassworditems -n default -o json |
  jq --arg f "$finalizer" '[.items[] | select(.metadata.finalizers == [$f])] | length') || held="no items to read"
check "every other item keeps the operator's finalizer" "$((item_count - 1))" "$held"
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
