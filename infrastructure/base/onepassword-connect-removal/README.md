# 1Password Connect removal

A one-off Job that removes what an old Helm release of 1Password Connect (chart `connect-1.17.0`, release `connect` in `default`) left in the cluster. The release record is gone, so `helm uninstall` cannot do it, and nothing in this repository installs Connect any more. Flux applies it through the `onepassword-connect-removal` Kustomization in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml).

| Leftover                                                          | Why it goes                                                                                                                                                |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClusterRoleBinding and ClusterRole `onepassword-connect-operator` | They grant the operator's ServiceAccount read and write on every Secret, and on Deployments, Pods and more, in every namespace. No pod uses that access    |
| ServiceAccount `onepassword-connect-operator` (default)           | Anyone who can start a pod in `default` could run as it and use that access                                                                                |
| CRD `onepassworditems.onepassword.com` and its OnePasswordItems   | No operator reads them. Each holds the path of a 1Password item and the finalizer `onepassword.com/finalizer.secret`, which only the operator would remove |

Before the merge, a read as firstmate of every kind it can list found these three objects labelled `app.kubernetes.io/instance=connect` and no others. firstmate cannot list Secrets, and kube-state-metrics reports a Secret's name and owner but not this label. The release was installed with Connect's credentials and an operator token, so the chart made two labelled Secrets under its default names, `op-credentials` and `onepassword-token`. Over the 30 days before the merge, kube-state-metrics showed neither of them, and no Secret whose name holds `connect` or `onepassword`, a Helm release record included. A Secret under another name that carries the label is not ruled out. Only an identity that can list Secrets can rule it out, with `kubectl get secrets --all-namespaces -l app.kubernetes.io/instance=connect -o custom-columns=NAMESPACE:.metadata.namespace,NAME:.metadata.name` against the production context. It prints names only, and an empty answer counts only when the command exits 0. The CRD came from the chart's `crds/` folder, which Helm does not label.

# What the Job does

[`remove.sh`](remove.sh), in this order:

1. Deletes the ClusterRoleBinding, then the ClusterRole and the ServiceAccount, and reads each one back. The binding goes first because it is the access that matters. If a finalizer holds one of them, the Job stops there.
2. Reads every OnePasswordItem and checks its finalizers. If any item holds a finalizer other than the operator's, the Job stops: another controller owns that one. If the deletion of any item has started, the Job stops too: removing its finalizer would finish that delete, which may not orphan what the item owns. The operator's access from step 1 is gone by then, and every item and the CRD stay as they were.
3. Removes the operator's finalizer from each item. The patch carries a JSON Patch `test` of the resourceVersion that step 2 read, so the API server refuses it if the item changed since.
4. Reads every item again. If any holds a finalizer, the Job stops and the CRD stays: an item gained one after step 2, or was created since.
5. Deletes every item with orphan propagation and waits until they are gone. The garbage collector takes each item out of the owner references of what it owns, so those objects stay.
6. Reads the items again. If any is there, the Job stops and the CRD stays: an item was created after step 5.
7. Deletes the CRD, now empty, and waits until it is gone.

Every step is safe to run again: a deleted object is skipped, and once the CRD is gone the Job only deletes what is already gone. A kubectl call that fails stops the Job, so a refused read never counts as an object that is gone.

The Job keeps what the items own, with one narrow exception. The operator's finalizer handler would have deleted each item's Secret, and removing the finalizer skips that. Deleting the CRD first would delete the items with background propagation, and garbage collection would then delete every object that names an item as its owner. Step 5 deletes the items with orphan propagation instead, so those objects stay, whatever their kind. The exception is accepted: step 6's read and step 7's delete are separate requests, so an item created between them goes with the CRD, and so does what it owns. Nothing in this repository creates OnePasswordItems, and no operator runs. Before the merge, kube-state-metrics showed no Secret owned by a OnePasswordItem. Two Secrets share a name with an item, `home-assistant-token` and `psn-accounts`; their owner is a SealedSecret.

The kubectl image has no shell, so an init container copies busybox's static musl build in as `sh`. The script uses only shell builtins and kubectl.

# Access

ServiceAccount `onepassword-connect-removal` (default), bound to:

| Role                                         | Grants                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClusterRole `onepassword-connect-removal`    | `get` and `delete` on the ClusterRoleBinding and ClusterRole named `onepassword-connect-operator`. `get`, `list`, `watch` and `delete` on the CRD named `onepassworditems.onepassword.com` (kubectl watches it by name to wait for it to go). `get`, `list`, `watch`, `patch` and `delete` on OnePasswordItems (kubectl watches each item to wait for it to go) |
| Role `onepassword-connect-removal` (default) | `get` and `delete` on the ServiceAccount named `onepassword-connect-operator`                                                                                                                                                                                                                                                                                   |

Nothing else: no Secrets, no other names, no create.

# Check it

[`verify/verify.sh`](verify/verify.sh) builds a throwaway kind cluster of its own at Kubernetes 1.32, seeds it with the leftovers in the shape production stores them (the chart's CRD and ClusterRole rules, 181 items with the operator's finalizer and a Ready status), applies the production overlay as Flux does and checks:

- access: with a token of the Job's ServiceAccount, `kubectl auth can-i --list` shows exactly the grants above beyond what a ServiceAccount with no bindings has. `kubectl auth can-i` for 8 verbs on every resource the API server lists, in two namespaces and across all, and by name for each leftover and for objects beside them, answers yes only for those grants.
- removed: the Job completes. An inventory of every object before and after differs by exactly the leftovers (and the APIService that the CRD's group had) and the Job's own ConfigMap, Job and pod. A Secret and a ConfigMap that items own stay with their data, and no longer name the items as owners. Every other Secret keeps its resourceVersion, and nothing is labelled `app.kubernetes.io/instance=connect`.
- rerun: the Job completes again after a removal, and on a half-done state where some items have no finalizer and the access objects are gone.
- held-access: with a finalizer on the ClusterRoleBinding, the Job fails and names it, and the CRD and every item stay as they were.
- fail-closed: with another finalizer on one item, the Job fails and names the item. The operator's access is gone, and the CRD and every item stay as they were.
- terminating: with one item's deletion started and a Secret that the item owns, the Job fails and names the item. The CRD and every item stay as they were, and the Secret stays.
- by-hand: `remove.sh` with the Job's token, through a stand-in kubectl. When an item's deletion starts between step 2 and its patch, the patch fails, the item keeps the operator's finalizer and the Secret it owns stays. When an item gains a finalizer after step 2, the script stops before the CRD. When an item is created after step 5, the script stops before the CRD. When the CRD read is refused, the script fails instead of reporting the CRD gone.

It needs docker, kind, kubectl, curl and jq, and takes about nine minutes. `RM_BREAK=<name>` breaks the manifests first (`wide-names`, `read-secrets`, `strip-any-finalizer`, `no-rerun`, `unconfirmed-deletes`, `unchecked-crd-read`, `no-recheck`, `no-orphan`, `crd-cascade`, `no-recount`, `no-terminating-check` or `no-version-test`); the run must then fail.

# After it has run

1. `flux get kustomization onepassword-connect-removal -n default` is Ready, and `kubectl get job onepassword-connect-removal -n default` shows it completed. `kubectl logs job/onepassword-connect-removal -n default` lists what it removed.
2. `kubectl get crd onepassworditems.onepassword.com` is not found, and no object of a kind firstmate can list is labelled `app.kubernetes.io/instance=connect`. That read leaves out Secrets, as above.
3. Remove this directory, `infrastructure/production/onepassword-connect-removal` and the Kustomization in `clusters/production/infrastructure.yaml` in a PR. Flux's prune then deletes the Job, its ConfigMap and its access.

If the Job failed, its log names the object or the item that stopped it. What stays depends on the step where it stopped:

- Step 1 or 2: every item and the CRD are as they were. After step 2, the operator's access is already gone.
- Step 3 or 4: some items have already lost the operator's finalizer, and the CRD stays.
- Step 6: the items that step 5 deleted are gone, and what they owned stays. The item that the log names was created after step 5, and it stays with the CRD.

A rerun starts again at step 1 and skips what is already done. The Kustomization stays not Ready until a run completes.
