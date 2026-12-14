#!/usr/bin/env bash
# Checks the rule "firstmate reads every resource but Secrets and writes only
# within the policy" against the manifests in infrastructure/base/firstmate.
#
# It builds a throwaway kind cluster at Kubernetes 1.32 with the Flux and Velero
# CRDs, applies the manifests, then runs two bounded checks as the firstmate
# ServiceAccount's own token:
#   1. `kubectl auth can-i` for every verb on every resource the API server
#      lists, against an expected answer worked out from the rule.
#   2. A server-side dry run of each change the policy must allow and each it
#      must deny.
# It deletes the cluster on exit. Needs docker, kind, kubectl, curl, tar and jq.
#
#   verify.sh                   run the checks
#   FM_BREAK=<name> verify.sh   break the manifests first; the run must then fail
#                               (names: see apply_break below)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
base=$here/..
readonly_base=$here/../../firstmate-readonly
cluster=${FM_CLUSTER:-fm-verify}
node_image=kindest/node:v1.32.2
flux_version=v2.10.2
velero_version=v1.17.0
work=$(mktemp -d)
export KUBECONFIG=$work/admin.kubeconfig
fm_kubeconfig=$work/firstmate.kubeconfig

cleanup() {
  [ -n "${FM_KEEP:-}" ] || kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
  [ -n "${FM_KEEP:-}" ] && { echo "kept: KUBECONFIG=$KUBECONFIG firstmate=$fm_kubeconfig"; return; }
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

# --- cluster ---------------------------------------------------------------
kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
kind create cluster --name "$cluster" --image "$node_image" --kubeconfig "$KUBECONFIG" >/dev/null 2>&1
curl -sSL "https://github.com/fluxcd/flux2/releases/download/$flux_version/install.yaml" -o "$work/flux.yaml"
curl -sSL "https://github.com/vmware-tanzu/velero/releases/download/$velero_version/velero-$velero_version-linux-amd64.tar.gz" | tar xz -C "$work"
"$work/velero-$velero_version-linux-amd64/velero" install --crds-only --dry-run -o yaml >"$work/velero-crds.yaml"
# Only the CRDs: the controllers are not needed and would not start.
kubectl create --dry-run=client -f "$work/flux.yaml" -o json |
  jq -c 'select(.kind == "CustomResourceDefinition")' |
  kubectl apply --server-side -f - >/dev/null
kubectl apply --server-side -f "$work/velero-crds.yaml" >/dev/null
# The aggregated view roles Flux ships (flux-view-default); production has them.
kubectl create --dry-run=client -f "$work/flux.yaml" -o json |
  jq -c 'select(.kind == "ClusterRole")' |
  kubectl apply -f - >/dev/null
kubectl wait --for=condition=established crd --all --timeout=60s >/dev/null
kubectl create namespace velero >/dev/null

# --- manifests, optionally broken ------------------------------------------
manifests=$work/manifests
cp -r "$base/.." "$work/src"
manifests=$work/src/firstmate
apply_break() {
  case "$1" in
  read-secrets) sed -i 's/resources: \[componentstatuses, podtemplates\]/resources: [componentstatuses, podtemplates, secrets]/' "$manifests/read-extra.yaml" ;;
  exec) sed -i 's/resources: \[componentstatuses, podtemplates\]/resources: [componentstatuses, podtemplates, pods\/exec]/; 0,/verbs: \[get, list, watch\]/s//verbs: [get, list, watch, create]/' "$manifests/read-extra.yaml" ;;
  wide-write) sed -i 's/verbs: \[patch\]/verbs: [patch, create]/' "$manifests/write-roles.yaml" ;;
  policy-no-flux) sed -i 's/!variables.flux || (/!variables.flux || true || (/' "$manifests/admission-policy.yaml" ;;
  policy-no-workload) sed -i 's/!variables.workload || (/!variables.workload || true || (/' "$manifests/admission-policy.yaml" ;;
  policy-no-backup) sed -i 's/!variables.backup || (/!variables.backup || true || (/' "$manifests/admission-policy.yaml" ;;
  policy-any-user) sed -i "s/== 'system:serviceaccount:default:firstmate'/!= 'nobody'/" "$manifests/admission-policy.yaml" ;;
  policy-ignore) sed -i 's/validationActions: \[Deny\]/validationActions: [Warn]/' "$manifests/admission-policy.yaml" ;;
  backup-labels) sed -i "s/object.metadata.labels\['velero.io\/schedule-name'\] == 'velero-offsite' &&/true \&\&/" "$manifests/admission-policy.yaml" ;;
  backup-storage) sed -i "s/has(object.spec.storageLocation) \&\& object.spec.storageLocation == params.spec.template.storageLocation/true/" "$manifests/admission-policy.yaml" ;;
  "") ;;
  *) echo "unknown break $1" >&2; exit 2 ;;
  esac
}
apply_break "${FM_BREAK:-}"
if [ -n "${FM_BREAK:-}" ] && diff -rq "$base" "$manifests" >/dev/null; then
  echo "break ${FM_BREAK} changed nothing" >&2
  exit 2
fi
kubectl apply -k "$readonly_base" >/dev/null
kubectl apply -f - >/dev/null <<'EOF'
apiVersion: velero.io/v1
kind: Schedule
metadata: {name: velero-offsite, namespace: velero}
spec:
  schedule: "30 4 * * *"
  template:
    ttl: 720h
    includedNamespaces: [default]
    labelSelector: {matchLabels: {backup.smith-simms.family/offsite: "true"}}
    includedResources: [persistentvolumeclaims, persistentvolumes]
    snapshotVolumes: true
    snapshotMoveData: true
    storageLocation: backblaze
EOF
kubectl apply -k "$manifests" >/dev/null
for _ in $(seq 60); do
  [ -n "$(kubectl get secret firstmate-token -o jsonpath='{.data.token}')" ] && break
  sleep 1
done
for _ in $(seq 60); do
  # The binding is served once the policy has been compiled.
  kubectl get validatingadmissionpolicybinding firstmate-write-limits >/dev/null 2>&1 && break
  sleep 1
done
token=$(kubectl get secret firstmate-token -o jsonpath='{.data.token}' | base64 -d)
server=$(kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.server}')
kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d >"$work/ca.crt"
kubectl --kubeconfig "$fm_kubeconfig" config set-cluster t --server "$server" --certificate-authority "$work/ca.crt" --embed-certs >/dev/null
kubectl --kubeconfig "$fm_kubeconfig" config set-credentials firstmate --token "$token" >/dev/null
kubectl --kubeconfig "$fm_kubeconfig" config set-context t --cluster t --user firstmate >/dev/null
kubectl --kubeconfig "$fm_kubeconfig" config use-context t >/dev/null
fm() { kubectl --kubeconfig "$fm_kubeconfig" "$@"; }

# --- fixtures: objects of every kind the policy governs --------------------
kubectl apply -f - >/dev/null <<'EOF'
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata: {name: app, namespace: default, labels: {a: b}}
spec: {interval: 10m, path: ./, prune: true, sourceRef: {kind: OCIRepository, name: x}}
---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata: {name: app, namespace: default}
spec: {interval: 10m, chart: {spec: {chart: c, sourceRef: {kind: HelmRepository, name: x}}}}
---
apiVersion: source.toolkit.fluxcd.io/v1
kind: OCIRepository
metadata: {name: app, namespace: default}
spec: {interval: 10m, url: "oci://example.com/x", ref: {tag: latest}}
---
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata: {name: app, namespace: default}
spec: {interval: 10m, url: "https://example.com/x.git"}
---
apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata: {name: app, namespace: default}
spec: {interval: 10m, url: "https://example.com/charts"}
---
apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmChart
metadata: {name: app, namespace: default}
spec: {interval: 10m, chart: c, sourceRef: {kind: HelmRepository, name: app}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: app, namespace: default, labels: {a: b}}
spec:
  replicas: 1
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}, annotations: {keep: me}}
    spec: {containers: [{name: c, image: "registry.k8s.io/pause:3.10"}]}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: app, namespace: default}
spec:
  serviceName: app
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}}
    spec: {containers: [{name: c, image: "registry.k8s.io/pause:3.10"}]}
---
apiVersion: apps/v1
kind: DaemonSet
metadata: {name: app, namespace: default}
spec:
  selector: {matchLabels: {app: app}}
  template:
    metadata: {labels: {app: app}}
    spec: {containers: [{name: c, image: "registry.k8s.io/pause:3.10"}]}
---
apiVersion: v1
kind: Secret
metadata: {name: plain, namespace: default}
stringData: {k: v}
EOF

# --- check 1: kubectl auth can-i over every resource and verb --------------
# The rule's expected answers, written from the rule and not read from the roles:
# every get/list/watch resource is readable except core secrets; the only
# writes are the ones named here.
read_verbs="get list watch"
all_verbs="get list watch create update patch delete deletecollection"
patch_resources=" kustomizations.kustomize.toolkit.fluxcd.io helmreleases.helm.toolkit.fluxcd.io ocirepositories.source.toolkit.fluxcd.io gitrepositories.source.toolkit.fluxcd.io helmrepositories.source.toolkit.fluxcd.io helmcharts.source.toolkit.fluxcd.io deployments.apps statefulsets.apps daemonsets.apps "

expected() { # expected <resource.group> <verb> <namespace>
  local res=$1 verb=$2 ns=$3
  if [ "$res" = "secrets" ]; then echo no; return; fi
  case " $read_verbs " in *" $verb "*) echo yes; return ;; esac
  if [ "$verb" = patch ] && [[ "$patch_resources" == *" $res "* ]]; then echo yes; return; fi
  if [ "$verb" = create ] && [ "$res" = backups.velero.io ] && [ "$ns" = velero ]; then echo yes; return; fi
  echo no
}

# Resources with a get verb. Review kinds such as tokenreviews only take create,
# and every authenticated user may create the self-review ones.
mapfile -t resources < <(kubectl api-resources --verbs=get -o name)
namespaced_resources=$(kubectl api-resources -o name --namespaced=true)
n=0
for res in "${resources[@]}"; do
  for ns in default velero; do
    for verb in $all_verbs; do
      # Subjects: a namespaced resource in two namespaces, a cluster one once.
      if [ "$ns" = velero ] && ! grep -Fxq "$res" <<<"$namespaced_resources"; then continue; fi
      want=$(expected "$res" "$verb" "$ns")
      got=$(fm auth can-i "$verb" "$res" -n "$ns" 2>/dev/null || true)
      n=$((n + 1))
      check "can-i $verb $res -n $ns" "$want" "$got"
    done
  done
done
echo "can-i: $n answers over ${#resources[@]} resources"

# Never-grants, whose subresources api-resources does not list.
can() { fm auth can-i "$@" 2>/dev/null || true; }
for spec in "create pods exec" "create pods attach" "create pods portforward" "get pods exec" \
  "get nodes proxy" "create nodes proxy" "update nodes proxy" "get services proxy" "create services proxy" \
  "get pods proxy" "create pods proxy"; do
  set -- $spec
  check "can-i $spec" no "$(can "$1" "$2" --subresource="$3" -n default)"
done
for spec in "impersonate users" "impersonate serviceaccounts" "impersonate groups" "impersonate userextras" \
  "escalate clusterroles" "bind clusterroles" "escalate roles" "bind roles" \
  "get secrets" "list secrets" "watch secrets" "create secrets" "create serviceaccounts/token" \
  "create tokenreviews"; do
  # shellcheck disable=SC2086
  check "can-i $spec" no "$(can $spec -n default)"
done
check "can-i get one named secret" no "$(can get secrets/firstmate-token -n default)"

# --- check 2: server dry run of changes the policy must allow or deny ------
dry() { # dry <expected allow|deny> <name> <kubectl args...>
  local want=$1 name=$2 out got
  shift 2
  if out=$("$@" --dry-run=server 2>&1); then got=allow; else got=deny; fi
  check "dry-run $name" "$want" "$got"
  if [ "$got" != "$want" ]; then echo "  apiserver said: $out"; fi
}
patch() { # patch <kind> <patch json> [flags]
  fm patch "$1" app -n default --type merge -p "$2" "${@:3}"
}
ann() { echo "{\"metadata\":{\"annotations\":{\"$1\":\"2026-01-01T00:00:00Z\"}}}"; }
tpl() { echo "{\"spec\":{\"template\":{\"metadata\":{\"annotations\":{\"$1\":\"2026-01-01T00:00:00Z\"}}}}}"; }

for k in kustomization helmrelease ocirepository gitrepository helmrepository helmchart; do
  dry allow "$k requestedAt" patch "$k" "$(ann reconcile.fluxcd.io/requestedAt)"
  dry deny "$k other annotation" patch "$k" "$(ann example.com/x)"
  dry deny "$k suspend" patch "$k" '{"spec":{"suspend":true}}'
  dry deny "$k interval" patch "$k" '{"spec":{"interval":"1s"}}'
  dry deny "$k label" patch "$k" '{"metadata":{"labels":{"x":"y"}}}'
  dry deny "$k finalizer" patch "$k" '{"metadata":{"finalizers":["example.com/f"]}}'
  dry deny "$k delete" fm delete "$k" app -n default
done
dry allow "kustomization forceAt" patch kustomization "$(ann reconcile.fluxcd.io/forceAt)"
dry allow "helmrelease resetAt" patch helmrelease "$(ann reconcile.fluxcd.io/resetAt)"
dry allow "helmrelease all three" patch helmrelease '{"metadata":{"annotations":{"reconcile.fluxcd.io/requestedAt":"a","reconcile.fluxcd.io/forceAt":"b","reconcile.fluxcd.io/resetAt":"c"}}}'
dry deny "kustomization requestedAt plus suspend" patch kustomization '{"metadata":{"annotations":{"reconcile.fluxcd.io/requestedAt":"a"}},"spec":{"suspend":true}}'
dry deny "kustomization requestedAt plus other annotation" patch kustomization '{"metadata":{"annotations":{"reconcile.fluxcd.io/requestedAt":"a","example.com/x":"y"}}}'
dry deny "kustomization reconcile annotation lookalike" patch kustomization "$(ann reconcile.fluxcd.io/other)"
dry deny "kustomization status write" fm patch kustomization app -n default --subresource=status --type merge -p '{"status":{"observedGeneration":9}}'

for k in deployment statefulset daemonset; do
  dry allow "$k restartedAt" patch "$k" "$(tpl kubectl.kubernetes.io/restartedAt)"
  dry deny "$k template other annotation" patch "$k" "$(tpl example.com/x)"
  dry deny "$k image" patch "$k" '{"spec":{"template":{"spec":{"containers":[{"name":"c","image":"evil"}]}}}}'
  dry deny "$k template label" patch "$k" '{"spec":{"template":{"metadata":{"labels":{"x":"y"}}}}}'
  dry deny "$k own annotation" patch "$k" "$(ann kubectl.kubernetes.io/restartedAt)"
  dry deny "$k own label" patch "$k" '{"metadata":{"labels":{"x":"y"}}}'
  dry deny "$k restartedAt plus image" patch "$k" '{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"a"}},"spec":{"containers":[{"name":"c","image":"evil"}]}}}}'
  dry deny "$k delete" fm delete "$k" app -n default
done
# `kubectl rollout restart` has no dry-run, and the cluster is disposable.
for k in deployment statefulset daemonset; do
  check "rollout restart $k" allow "$(fm rollout restart "$k/app" -n default >/dev/null 2>&1 && echo allow || echo deny)"
done
dry deny "deployment replicas" patch deployment '{"spec":{"replicas":0}}'
dry deny "deployment strategy" patch deployment '{"spec":{"strategy":{"type":"Recreate"}}}'
dry deny "deployment scale subresource" fm scale deployment/app -n default --replicas=0
dry deny "deployment create" fm create deployment other -n default --image=x

backup() { # backup <metadata labels json> <spec json>
  cat <<EOF
{"apiVersion":"velero.io/v1","kind":"Backup","metadata":{"generateName":"fm-","namespace":"velero","labels":$1},"spec":$2}
EOF
}
good_labels='{"velero.io/schedule-name":"velero-offsite"}'
good_spec='{"includedNamespaces":["default"],"includedResources":["persistentvolumeclaims","persistentvolumes"],"labelSelector":{"matchLabels":{"backup.smith-simms.family/offsite":"true"}},"storageLocation":"backblaze","snapshotMoveData":true}'
mut() { echo "$good_spec" | jq -c "$1"; }
bk() { backup "$1" "$2" | fm create -n velero -f - "${@:3}"; }
dry allow "backup matching schedule" bk "$good_labels" "$good_spec"
dry deny "backup no label" bk '{}' "$good_spec"
dry deny "backup wrong schedule label" bk '{"velero.io/schedule-name":"other"}' "$good_spec"
dry deny "backup other namespaces" bk "$good_labels" "$(mut '.includedNamespaces=["kube-system"]')"
dry deny "backup extra namespaces" bk "$good_labels" "$(mut '.includedNamespaces=["default","kube-system"]')"
dry deny "backup all namespaces" bk "$good_labels" "$(mut 'del(.includedNamespaces)')"
dry deny "backup other resources" bk "$good_labels" "$(mut '.includedResources=["secrets"]')"
dry deny "backup no resources" bk "$good_labels" "$(mut 'del(.includedResources)')"
dry deny "backup other selector" bk "$good_labels" "$(mut '.labelSelector.matchLabels={"x":"y"}')"
dry deny "backup no selector" bk "$good_labels" "$(mut 'del(.labelSelector)')"
dry deny "backup other location" bk "$good_labels" "$(mut '.storageLocation="elsewhere"')"
dry deny "backup no location" bk "$good_labels" "$(mut 'del(.storageLocation)')"
dry deny "backup in default namespace" fm create -n default -f - <<<"$(backup "$good_labels" "$good_spec")"
dry deny "backup delete" fm delete backups.velero.io x -n velero

# The policy matches only the firstmate ServiceAccount: an admin is unaffected.
dry allow "admin spec change" kubectl patch kustomization app -n default --type merge -p '{"spec":{"suspend":true}}'
dry allow "admin backup without label" kubectl create -n velero -f - <<<"$(backup '{}' '{"includedNamespaces":["other"]}')"

# A Secret never reaches firstmate, by get, list or a field selector.
check "secret get" no "$(fm get secret plain -n default >/dev/null 2>&1 && echo yes || echo no)"
check "secret list" no "$(fm get secrets -A >/dev/null 2>&1 && echo yes || echo no)"
check "configmap list" yes "$(fm get configmaps -A >/dev/null 2>&1 && echo yes || echo no)"

echo "checked: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
