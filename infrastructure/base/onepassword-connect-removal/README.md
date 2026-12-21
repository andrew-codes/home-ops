# 1Password Connect removal

A one-off Job that removes what an old Helm release of 1Password Connect (chart `connect-1.17.0`, release `connect` in `default`) left in the cluster. The release record is gone, so `helm uninstall` cannot do it, and nothing in this repository installs Connect any more. Flux applies it through the `onepassword-connect-removal` Kustomization in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml).

| Leftover                                                          | Why it goes                                                                                                                                                |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClusterRoleBinding and ClusterRole `onepassword-connect-operator` | They grant the operator's ServiceAccount read and write on every Secret, and on Deployments, Pods and more, in every namespace. No pod uses that access    |
| ServiceAccount `onepassword-connect-operator` (default)           | Anyone who can start a pod in `default` could run as it and use that access                                                                                |
| CRD `onepassworditems.onepassword.com` and its OnePasswordItems   | No operator reads them. Each holds the path of a 1Password item and the finalizer `onepassword.com/finalizer.secret`, which only the operator would remove |

These three objects are the only ones labelled `app.kubernetes.io/instance=connect`. The CRD came from the chart's `crds/` folder, which Helm does not label.

# What the Job does

[`remove.sh`](remove.sh), in this order:

1. Deletes the ClusterRoleBinding, then the ClusterRole and the ServiceAccount. The binding goes first because it is the access that matters.
2. Reads every OnePasswordItem and checks its finalizers. If any item holds a finalizer other than the operator's, it stops and changes nothing: another controller owns that one.
3. Removes the operator's finalizer from each item. The patch carries a JSON Patch `test`, so the API server refuses it if the finalizers changed since step 2.
4. Deletes the CRD, which deletes the items with it, and waits until it is gone.

Every step is safe to run again: a deleted object is skipped, and once the CRD is gone the Job only deletes what is already gone.

No Secret goes. The operator's finalizer handler would have deleted each item's Secret; removing the finalizer skips that. Before the merge, kube-state-metrics showed no Secret owned by a OnePasswordItem, so garbage collection removes none either. Two Secrets share a name with an item, `home-assistant-token` and `psn-accounts`; their owner is a SealedSecret.

The kubectl image has no shell, so an init container copies busybox's static musl build in as `sh`. The script uses only shell builtins and kubectl.

# Access

ServiceAccount `onepassword-connect-removal` (default), bound to:

| Role                                         | Grants                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClusterRole `onepassword-connect-removal`    | `get` and `delete` on the ClusterRoleBinding and ClusterRole named `onepassword-connect-operator`. `get`, `list`, `watch` and `delete` on the CRD named `onepassworditems.onepassword.com` (kubectl watches it by name to wait for it to go). `get`, `list` and `patch` on OnePasswordItems |
| Role `onepassword-connect-removal` (default) | `get` and `delete` on the ServiceAccount named `onepassword-connect-operator`                                                                                                                                                                                                               |

Nothing else: no Secrets, no other names, no create.

# Check it

[`verify/verify.sh`](verify/verify.sh) builds a throwaway kind cluster at Kubernetes 1.32, seeds it with the leftovers in the shape production stores them (the chart's CRD and ClusterRole rules, 181 items with the operator's finalizer and a Ready status) and checks:

- access: `kubectl auth can-i` with a token of the Job's ServiceAccount, for 8 verbs on every resource with a `get` verb, in two namespaces, and by name for each leftover and for objects beside them. Only the grants above answer yes.
- removed: the Job completes. An inventory of every object before and after differs by exactly the leftovers (and the APIService that the CRD's group had), every Secret keeps its resourceVersion, and nothing is labelled `app.kubernetes.io/instance=connect`.
- rerun: the Job completes again after a removal, and on a half-done state where some items have no finalizer and the access objects are gone.
- fail-closed: with another finalizer on one item, the Job fails, and the CRD and every item stay as they were.

It needs docker, kind, kubectl, curl and jq, and takes about four minutes. `RM_BREAK=<name>` breaks the manifests first (`wide-names`, `read-secrets`, `strip-any-finalizer` or `no-rerun`); the run must then fail.

# After it has run

1. `flux get kustomization onepassword-connect-removal -n default` is Ready, and `kubectl get job onepassword-connect-removal -n default` shows it completed. `kubectl logs job/onepassword-connect-removal -n default` lists what it removed.
2. `kubectl get crd onepassworditems.onepassword.com` is not found, and no object is labelled `app.kubernetes.io/instance=connect`.
3. Remove this directory, `infrastructure/production/onepassword-connect-removal` and the Kustomization in `clusters/production/infrastructure.yaml` in a PR. Flux's prune then deletes the Job, its ConfigMap and its access. Remove the OnePasswordItem read from [`firstmate`](../firstmate/README.md) and the CRD from its `verify.sh` in the same PR.

If the Job failed, its log names the item or the step. The Kustomization stays not Ready until a run completes.
