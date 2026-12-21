# shellcheck shell=sh
# Removes what the 1Password Connect Helm release (chart connect-1.17.0) left in
# the cluster. See README.md. Every step is safe to run again.
#
# It runs in busybox's shell inside the kubectl image, so only shell builtins and
# kubectl are available: no cat, grep or head.
set -eu

operator=onepassword-connect-operator
crd=onepassworditems.onepassword.com
finalizer=onepassword.com/finalizer.secret

# The binding goes first: it is what still grants read and write on every Secret.
# --wait=false because these kinds have no finalizers, and waiting would need list
# and watch, which the role does not grant.
kubectl delete clusterrolebinding "$operator" --ignore-not-found --wait=false
kubectl delete clusterrole "$operator" --ignore-not-found --wait=false
kubectl delete serviceaccount "$operator" --namespace default --ignore-not-found --wait=false

if [ -z "$(kubectl get crd "$crd" --ignore-not-found -o name)" ]; then
  echo "$crd is gone; nothing left to remove"
  exit 0
fi

# No operator runs, so nothing clears its finalizer and the CRD's deletion would
# wait for the items forever. The operator's finalizer handler would have deleted
# each item's Secret; removing the finalizer here skips that, so no Secret goes.
items=$(kubectl get onepassworditems --all-namespaces \
  -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{" "}{.metadata.finalizers}{"\n"}{end}')

# Check every item before changing any, so an unknown finalizer stops the run
# with nothing changed. Another controller's finalizer is not ours to remove.
held=0
while read -r namespace name finalizers; do
  [ -n "$name" ] || continue
  case "$finalizers" in
  "[\"$finalizer\"]") held=$((held + 1)) ;;
  "") ;;
  *)
    echo "OnePasswordItem $namespace/$name has finalizers $finalizers; removing nothing" >&2
    exit 1
    ;;
  esac
done <<EOF
$items
EOF

# The test operation makes the API server refuse the patch if the finalizers
# changed since the check above.
patch='[{"op":"test","path":"/metadata/finalizers","value":["'"$finalizer"'"]},{"op":"remove","path":"/metadata/finalizers"}]'
while read -r namespace name finalizers; do
  [ "$finalizers" = "[\"$finalizer\"]" ] || continue
  kubectl patch onepassworditem "$name" --namespace "$namespace" --type json --patch "$patch" >/dev/null
done <<EOF
$items
EOF
echo "removed $finalizer from $held OnePasswordItems"

# Deleting the CRD deletes every remaining item with it.
kubectl delete crd "$crd" --timeout=5m
