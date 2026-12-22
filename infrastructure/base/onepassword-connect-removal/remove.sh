# shellcheck shell=sh
# Removes what the 1Password Connect Helm release (chart connect-1.17.0) left in
# the cluster. See README.md. Every step is safe to run again.
#
# It runs in busybox's shell inside the kubectl image, so only shell builtins and
# kubectl are available: no cat, grep or head.
#
# Each kubectl read goes into a variable on its own line. set -e stops the
# script when that assignment fails; a read inside a test or a here-document
# would turn a refused read into an empty answer.
set -eu

operator=onepassword-connect-operator
crd=onepassworditems.onepassword.com
finalizer=onepassword.com/finalizer.secret

# --wait=false because waiting would need list and watch, which the role does
# not grant. An object without finalizers is gone when its delete returns, so
# the read after it finds the object only while a finalizer holds it.
remove_access() { # remove_access <kind> [--namespace <namespace>]
  kubectl delete "$@" "$operator" --ignore-not-found --wait=false
  left=$(kubectl get "$@" "$operator" --ignore-not-found -o name)
  if [ -n "$left" ]; then
    echo "$left is still there after its delete; a finalizer holds it" >&2
    exit 1
  fi
}

# The binding goes first: it is what still grants read and write on every Secret.
remove_access clusterrolebinding
remove_access clusterrole
remove_access serviceaccount --namespace default

present=$(kubectl get crd "$crd" --ignore-not-found -o name)
if [ -z "$present" ]; then
  echo "$crd is gone; nothing left to remove"
  exit 0
fi

# One line per item: its namespace, name and resourceVersion, "deleting=" with
# the time its deletion started if it has, and its finalizers.
list_items() {
  kubectl get onepassworditems --all-namespaces \
    -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{" "}{.metadata.resourceVersion}{" deleting="}{.metadata.deletionTimestamp}{" "}{.metadata.finalizers}{"\n"}{end}'
}

# No operator runs, so nothing clears its finalizer and the CRD's deletion would
# wait for the items forever. The operator's finalizer handler would have deleted
# each item's Secret; removing the finalizer here skips that, so no Secret goes.
items=$(list_items)

# Check every item before changing any. Another controller's finalizer is not
# ours to remove, so one stops the run with every item and the CRD untouched.
# So does an item whose deletion has started: removing its finalizer would finish
# that delete, which may not orphan what the item owns.
held=0
while read -r namespace name version deleting finalizers; do
  [ -n "$name" ] || continue
  if [ "$deleting" != "deleting=" ]; then
    echo "OnePasswordItem $namespace/$name is already being deleted; leaving every item and the CRD as they are" >&2
    exit 1
  fi
  case "$finalizers" in
  "[\"$finalizer\"]") held=$((held + 1)) ;;
  "") ;;
  *)
    echo "OnePasswordItem $namespace/$name has finalizers $finalizers; leaving every item and the CRD as they are" >&2
    exit 1
    ;;
  esac
done <<EOF
$items
EOF

# The test operation makes the API server refuse the patch if the item changed
# in any way since the check above, its finalizers and deletion included.
while read -r namespace name version deleting finalizers; do
  [ "$finalizers" = "[\"$finalizer\"]" ] || continue
  kubectl patch onepassworditem "$name" --namespace "$namespace" --type json \
    --patch '[{"op":"test","path":"/metadata/resourceVersion","value":"'"$version"'"},{"op":"remove","path":"/metadata/finalizers"}]' >/dev/null
done <<EOF
$items
EOF
echo "removed $finalizer from $held OnePasswordItems"

# The patches guard only the items they change. An item that gained a finalizer
# since the check, or was created since, would hold its delete below, so read
# them all again right before it.
items=$(list_items)
while read -r namespace name version deleting finalizers; do
  [ -n "$name" ] || continue
  if [ -n "$finalizers" ]; then
    echo "OnePasswordItem $namespace/$name has finalizers $finalizers; leaving the CRD in place" >&2
    exit 1
  fi
done <<EOF
$items
EOF

# Deleting the CRD would delete the items with background propagation, and the
# garbage collector would then delete every object whose owner reference names
# one. Orphan propagation keeps those objects: the collector takes the item out
# of their owner references before the item goes. kubectl waits until every
# item is gone.
kubectl delete onepassworditems --all --all-namespaces --cascade=orphan --timeout=5m >/dev/null
echo "deleted every OnePasswordItem; what they owned stays"

# An item created since that delete would go with the CRD, and so would what it owns.
remaining=$(list_items)
if [ -n "$remaining" ]; then
  echo "OnePasswordItems are still there after their delete; leaving the CRD in place:" >&2
  echo "$remaining" >&2
  exit 1
fi
kubectl delete crd "$crd" --timeout=5m
