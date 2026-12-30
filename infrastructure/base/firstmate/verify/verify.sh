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
# It deletes the cluster it made on exit, and when it begins, the cluster of a run
# that was killed. It touches no other cluster.
# Needs docker, kind, kubectl, curl, tar, jq and python3.
#
#   verify.sh                   run the checks
#   FM_BREAK=<name> verify.sh   break the manifests first; the run must then fail
#                               (names: see apply_break below)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
base=$here/..
readonly_base=$here/../../firstmate-readonly
# A name of its own per run, which keeps the clusters and networks of two runs apart.
cluster=fm-verify-$$
node_image=kindest/node:v1.32.2
flux_version=v2.9.5
velero_version=v1.18.2
snapshotter_version=v8.7.1
traefik_chart_version=42.4.1
tailscale_chart=tailscale-operator-1.104.7-1794525520-55d1df3c16b2ac1871908b78f37b4c341b963b3bb626ab1c18ed48b69620ef8b
if [ -z "${FM_KEEP:-}" ]; then
  . "$here/../../../../packages/test-leftovers/leftovers.sh"
  # kind's usual network is shared by every cluster, and this run removes the networks it makes.
  export KIND_EXPERIMENTAL_DOCKER_NETWORK=$cluster
fi
work=$(mktemp -d)
export KUBECONFIG=$work/admin.kubeconfig
fm_kubeconfig=$work/firstmate.kubeconfig
if [ -n "${FM_KEEP:-}" ]; then
  trap 'echo "kept: KUBECONFIG=$KUBECONFIG firstmate=$fm_kubeconfig"' EXIT
fi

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
if ! kind create cluster --name "$cluster" --image "$node_image" --kubeconfig "$KUBECONFIG" >"$work/kind.log" 2>&1; then
  echo "kind could not create the cluster $cluster:" >&2
  cat "$work/kind.log" >&2
  exit 1
fi
curl -sSfL --max-time 300 "https://github.com/fluxcd/flux2/releases/download/$flux_version/install.yaml" -o "$work/flux.yaml"
curl -sSfL --max-time 300 "https://github.com/vmware-tanzu/velero/releases/download/$velero_version/velero-$velero_version-linux-amd64.tar.gz" | tar xz -C "$work"
"$work/velero-$velero_version-linux-amd64/velero" install --crds-only --dry-run -o yaml >"$work/velero-crds.yaml"
# Only the CRDs: the controllers are not needed and would not start.
kubectl create --dry-run=client -f "$work/flux.yaml" -o json |
  jq -c 'select(.kind == "CustomResourceDefinition")' |
  kubectl apply --server-side -f - >/dev/null
kubectl apply --server-side -f "$work/velero-crds.yaml" >/dev/null
# The other CRD groups this repository installs, so can-i covers them too.
# external-snapshotter is a kustomize remote in infrastructure/base/snapshot-controller.
# kustomize's own git fetch of it gives up after 27 seconds, so curl fetches the
# tag's archive and kustomize builds the same folder from disk.
curl -sSfL --max-time 300 "https://github.com/kubernetes-csi/external-snapshotter/archive/refs/tags/$snapshotter_version.tar.gz" |
  tar xz -C "$work" --wildcards '*/client/config/crd/*'
kubectl apply --server-side -k "$work/external-snapshotter-${snapshotter_version#v}/client/config/crd" >/dev/null
mkdir "$work/traefik" "$work/tailscale"
curl -sSfL --max-time 300 "https://traefik.github.io/charts/traefik/traefik-$traefik_chart_version.tgz" | tar xz -C "$work/traefik"
kubectl apply --server-side -f "$work/traefik/traefik/crds" >/dev/null
curl -sSfL --max-time 300 "https://pkgs.tailscale.com/helmcharts/$tailscale_chart.tgz" | tar xz -C "$work/tailscale"
# The chart wraps each CRD in one `{{- if ... }}` and one `{{- end }}` line.
for f in "$work"/tailscale/tailscale-operator/templates/tailscale.com_*.yaml; do
  grep -v '^{{' "$f" | kubectl apply --server-side -f - >/dev/null
done
# The aggregated view roles Flux ships (flux-view-default); production has them.
kubectl create --dry-run=client -f "$work/flux.yaml" -o json |
  jq -c 'select(.kind == "ClusterRole")' |
  kubectl apply -f - >/dev/null
kubectl wait --for=condition=established crd --all --timeout=60s >/dev/null
kubectl create namespace velero >/dev/null

# --- manifests, optionally broken ------------------------------------------
manifests=$work/firstmate
cp -r "$base" "$manifests"
# Takes one spec field out of the policy's two comparisons with the template.
uncompared() {
  sed -i "s/\['ttl', 'hooks'\]/['ttl', 'hooks', '$1']/g" "$manifests/admission-policy.yaml"
}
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
  backup-ttl) sed -i "s/has(object.spec.ttl) \&\& duration(object.spec.ttl) == duration(params.spec.template.ttl) \&\&/true \&\&/" "$manifests/admission-policy.yaml" ;;
  backup-snapshot) sed -i "s/has(object.spec.snapshotMoveData) \&\& object.spec.snapshotMoveData == params.spec.template.snapshotMoveData \&\&/true \&\&/" "$manifests/admission-policy.yaml"; uncompared snapshotMoveData ;;
  backup-snapshotvolumes) sed -i "s/has(object.spec.snapshotVolumes) \&\& object.spec.snapshotVolumes == params.spec.template.snapshotVolumes \&\&/true \&\&/" "$manifests/admission-policy.yaml"; uncompared snapshotVolumes ;;
  backup-hooks) sed -i "s/(!has(object.spec.hooks) || !has(object.spec.hooks.resources) || size(object.spec.hooks.resources) == 0)/true/" "$manifests/admission-policy.yaml" ;;
  restore-create) sed -i 's/resources: \[backups\]/resources: [backups, restores]/' "$manifests/write-roles.yaml" ;;
  read-traefik) sed -i "s/apiGroups: \[traefik.io\]/apiGroups: [traefik.example]/" "$manifests/read-extra.yaml" ;;
  backup-filters) sed -i "s/k in \['ttl', 'hooks'\]/true || k in ['ttl', 'hooks']/" "$manifests/admission-policy.yaml" ;;
  backup-template) sed -i "s/|| k in object.spec))/|| true))/" "$manifests/admission-policy.yaml" ;;
  backup-timeout) sed -i "s/duration(object.spec\[k\]) == duration(k in params.spec.template ? params.spec.template\[k\] : '0s')/object.spec[k] == (k in params.spec.template ? params.spec.template[k] : '0s')/" "$manifests/admission-policy.yaml" ;;
  backup-storage) sed -i "s/has(object.spec.storageLocation) \&\& object.spec.storageLocation == params.spec.template.storageLocation/true/" "$manifests/admission-policy.yaml"; uncompared storageLocation ;;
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
resource_list=$(kubectl api-resources --verbs=get -o name)
namespaced_resources=$(kubectl api-resources -o name --namespaced=true)
mapfile -t resources <<<"$resource_list"
# The loop below would skip a kind that discovery omits and still pass, so every
# installed CRD must be in the lists it reads.
listed() { grep -Fxq "$1" <<<"$2" && echo yes || echo no; }
crds=$(kubectl get crd -o jsonpath='{range .items[*]}{.metadata.name} {.spec.scope}{"\n"}{end}')
while read -r crd scope; do
  check "discovery lists $crd" yes "$(listed "$crd" "$resource_list")"
  [ "$scope" = Cluster ] || check "discovery lists $crd as namespaced" yes "$(listed "$crd" "$namespaced_resources")"
done <<<"$crds"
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
  # shellcheck disable=SC2086  # each spec is a verb, a resource and a subresource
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
# For a refusal that has to be for the stated reason: any other failure is not it.
refused() { # refused <reason> <name> <command...>
  local reason=$1 name=$2 out got
  shift 2
  if out=$("$@" 2>&1); then got=allow; elif grep -qF "$reason" <<<"$out"; then got=deny; else got=error; fi
  check "$name" deny "$got"
  if [ "$got" != deny ]; then echo "  apiserver said: $out"; fi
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
good_spec='{"includedNamespaces":["default"],"includedResources":["persistentvolumeclaims","persistentvolumes"],"labelSelector":{"matchLabels":{"backup.smith-simms.family/offsite":"true"}},"storageLocation":"backblaze","snapshotVolumes":true,"snapshotMoveData":true,"ttl":"720h0m0s","hooks":{}}'
mut() { echo "$good_spec" | jq -c "$1"; }
bk() { backup "$1" "$2" | fm create -n velero -f - "${@:3}"; }
dry allow "backup matching schedule" bk "$good_labels" "$good_spec"
dry allow "backup ttl as 720h" bk "$good_labels" "$(mut '.ttl="720h"')"
dry deny "backup snapshotMoveData false" bk "$good_labels" "$(mut '.snapshotMoveData=false')"
dry deny "backup no snapshotMoveData" bk "$good_labels" "$(mut 'del(.snapshotMoveData)')"
dry deny "backup snapshotVolumes false" bk "$good_labels" "$(mut '.snapshotVolumes=false')"
dry deny "backup no snapshotVolumes" bk "$good_labels" "$(mut 'del(.snapshotVolumes)')"
dry deny "backup other ttl" bk "$good_labels" "$(mut '.ttl="8760h"')"
dry deny "backup no ttl" bk "$good_labels" "$(mut 'del(.ttl)')"
dry deny "backup hooks" bk "$good_labels" "$(mut '.hooks={"resources":[{"name":"h","post":[{"exec":{"command":["true"]}}]}]}')"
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
# Whatever a Backup says beyond the Schedule's template can leave the data out, so
# every field the installed CRD has is tried with a value the template does not
# hold. The fields come from the CRD, so a Velero upgrade that adds one is tried too.
others=$(kubectl get crd backups.velero.io -o json | jq -c --argjson good "$good_spec" '
  def sample:
    if .enum then .enum[0]
    elif .type == "string" then "1s"
    elif .type == "integer" then 1
    elif .type == "boolean" then true
    elif .type == "array" then [.items | sample]
    elif .properties then .properties | map_values(sample)
    else {x: (.additionalProperties // {type: "string"} | sample)}
    end;
  .spec.versions[] | select(.storage) | .schema.openAPIV3Schema.properties.spec.properties | to_entries[]
  | .key as $field
  | (if .value.type == "boolean" then true, false else .value | sample end) as $value
  | select($good[$field] != $value)
  | {field: $field, spec: ($good + {($field): $value})}')
[ -n "$others" ] || { echo "no Backup fields read from the CRD" >&2; exit 1; }
tried=0
while read -r other; do
  field=$(jq -r .field <<<"$other")
  out=$(bk "$good_labels" "$(jq -c .spec <<<"$other")" --dry-run=server 2>&1 || true)
  tried=$((tried + 1))
  # Refused by the policy, not by the CRD schema, which would hide an open field.
  check "backup with its own $field $(jq -c --arg f "$field" '.spec[$f]' <<<"$other") is refused by the policy" yes \
    "$(grep -q firstmate-write-limits <<<"$out" && echo yes || echo no)"
done <<<"$others"
echo "backup fields: $tried values tried"
# The exclusions that would leave the data out under the offsite label.
for exclusion in '.excludedResources=["persistentvolumeclaims"]' '.excludedResources=["persistentvolumes"]' '.excludedNamespaces=["default"]'; do
  refused firstmate-write-limits "backup $exclusion" bk "$good_labels" "$(mut "$exclusion")" --dry-run=server
done
# The real client: the command the README and the policy message name. It copies
# the Schedule's template whole and needs no Velero controller. The cluster is
# disposable, so this one creates a Backup.
velero_cli=$work/velero-$velero_version-linux-amd64/velero
check "velero backup create --from-schedule" allow "$("$velero_cli" backup create real-from-schedule --from-schedule velero-offsite --kubeconfig "$fm_kubeconfig" -n velero >/dev/null 2>&1 && echo allow || echo deny)"
# The CLI reads the named BackupStorageLocation before it creates anything, so
# the fixture lets the wide request reach the admission policy.
kubectl apply -f - >/dev/null <<'EOF'
apiVersion: velero.io/v1
kind: BackupStorageLocation
metadata: {name: backblaze, namespace: velero}
spec: {provider: aws, objectStorage: {bucket: fixture}}
EOF
wide_out=$("$velero_cli" backup create real-wide --include-namespaces kube-system --labels velero.io/schedule-name=velero-offsite --storage-location backblaze --kubeconfig "$fm_kubeconfig" -n velero 2>&1 || true)
check "velero backup create with other namespaces is refused by the policy" yes "$(grep -q firstmate-write-limits <<<"$wide_out" && echo yes || echo no)"
# The operator's restore check creates a Restore from such a Backup, which the
# policy must leave alone; firstmate has no right to create one.
restore() { # restore <kubeconfig> <name>
  "$velero_cli" restore create "$2" --from-backup real-from-schedule --namespace-mappings default:velero-restore-check \
    --include-resources persistentvolumeclaims,persistentvolumes --kubeconfig "$1" -n velero
}
check "admin velero restore create" allow "$(restore "$KUBECONFIG" admin-restore >/dev/null 2>&1 && echo allow || echo deny)"
refused 'cannot create resource "restores"' "firstmate velero restore create" restore "$fm_kubeconfig" firstmate-restore
# A Schedule that says more: a Backup has to say it too, and a duration matches
# however it is written.
kubectl patch schedules.velero.io velero-offsite -n velero --type merge \
  -p '{"spec":{"template":{"csiSnapshotTimeout":"10m","itemOperationTimeout":"1h","defaultVolumesToFsBackup":false}}}' >/dev/null
longer=$(mut '.csiSnapshotTimeout="600s" | .itemOperationTimeout="60m" | .defaultVolumesToFsBackup=false')
# The policy reads the Schedule from a cache that trails the patch.
for _ in $(seq 60); do
  bk "$good_labels" "$longer" --dry-run=server >/dev/null 2>&1 && break
  sleep 1
done
dry allow "backup with the Schedule's durations written another way" bk "$good_labels" "$longer"
for omitted in defaultVolumesToFsBackup csiSnapshotTimeout itemOperationTimeout; do
  refused firstmate-write-limits "backup without the Schedule's $omitted" bk "$good_labels" "$(jq -c "del(.$omitted)" <<<"$longer")" --dry-run=server
done
dry deny "backup with another csiSnapshotTimeout" bk "$good_labels" "$(jq -c '.csiSnapshotTimeout="1s"' <<<"$longer")"
check "velero backup create from the Schedule with timeouts" allow "$("$velero_cli" backup create real-with-timeouts --from-schedule velero-offsite --kubeconfig "$fm_kubeconfig" -n velero >/dev/null 2>&1 && echo allow || echo deny)"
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
