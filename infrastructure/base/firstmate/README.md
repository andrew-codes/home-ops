# Firstmate cluster identity

The identity Firstmate uses on firstmate-vm: it reads every resource except Secrets and makes three kinds of change, each held to one field by an admission policy. Flux applies it through the `firstmate` Kustomization in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml), after `firstmate-readonly` and `velero`. The Mac keeps the smaller [`firstmate-readonly`](../firstmate-readonly/README.md) identity, which this one leaves as it is.

| Object | Purpose |
| --- | --- |
| ServiceAccount `firstmate` (default) | The identity |
| Secret `firstmate-token` | `kubernetes.io/service-account-token`. The cluster fills in the token, so no secret value is committed |
| ClusterRoleBindings `firstmate-view`, `firstmate-cluster-scoped`, `firstmate-velero-read` | Bind `view` and the `firstmate-readonly-cluster-scoped` and `firstmate-readonly-velero` roles from `firstmate-readonly` |
| ClusterRole and ClusterRoleBinding `firstmate-read-extra` | What those three leave out, see below |
| ClusterRole and ClusterRoleBinding `firstmate-flux-reconcile` | `patch` on Flux Kustomizations, HelmReleases, OCIRepositories, GitRepositories, HelmRepositories and HelmCharts |
| ClusterRole and ClusterRoleBinding `firstmate-rollout-restart` | `patch` on Deployments, StatefulSets and DaemonSets |
| Role and RoleBinding `firstmate-velero-backup` (velero) | `create` on Velero Backups in the `velero` namespace only |
| ValidatingAdmissionPolicy and binding `firstmate-write-limits` | Limits each write above to one field, see below |

# Grants

Read, in every namespace: everything `view` covers (workloads, Services, ConfigMaps, pod logs, events, Flux and VictoriaMetrics objects, and the rest of the aggregated roles), the cluster-scoped objects and Velero objects of the two `firstmate-readonly` roles, and in `firstmate-read-extra`:

- Roles and RoleBindings, Leases, `events.k8s.io` Events, APIServices, PriorityClasses, IngressClasses, RuntimeClasses, VolumeAttachments, VolumeAttributesClasses, CSIStorageCapacities, CertificateSigningRequests, FlowSchemas and PriorityLevelConfigurations, ComponentStatuses and PodTemplates.
- Velero DownloadRequests and ServerStatusRequests, which `firstmate-readonly-velero` omits.
- Installed CRD groups that no aggregated role covers: SealedSecrets (ciphertext only), Gateway API and VM Operator. When a new operator installs CRDs that `view` does not aggregate, add its group here.

Writes, and the one field the policy lets each change:

| Write | Allowed change |
| --- | --- |
| `patch` Flux Kustomization, HelmRelease, OCIRepository, GitRepository, HelmRepository, HelmChart | The annotations `reconcile.fluxcd.io/requestedAt`, `forceAt` and `resetAt`, which is `flux reconcile`, a forced run and a reset. Nothing else in the object |
| `patch` Deployment, StatefulSet, DaemonSet | The pod template annotation `kubectl.kubernetes.io/restartedAt`, which is `kubectl rollout restart`. The API server also moves the DaemonSet annotation `deprecated.daemonset.template.generation` on any template change, so that one may differ too |
| `create` Velero Backup in `velero` | A Backup that carries the label `velero.io/schedule-name=velero-offsite` and the `includedNamespaces`, `includedResources`, `labelSelector` and `storageLocation` of the `velero-offsite` Schedule, which is `velero backup create --from-schedule velero-offsite` |

The policy matches only `system:serviceaccount:default:firstmate`, denies, and has `failurePolicy: Fail`. A missing Schedule, a missing field or an expression error refuses the write, so Firstmate loses its writes and keeps its reads. Suspend and resume, deleting pods, Jobs and restores are not granted: suspending a Kustomization is a spec change, which the policy refuses.

# Never grants

- Secrets: no `get`, `list` or `watch`, directly or through another role. Reading Secret values needs a decision of its own and a new role in a PR.
- `pods/exec`, `pods/attach`, `pods/portforward`, `nodes/proxy` and `services/proxy`.
- `impersonate`, `escalate` and `bind`, and wildcard resources or verbs outside Gateway API and VM Operator reads.
- `create`, `update` or `delete` on anything but the Backup create above, and no `delete` anywhere.

# Check it

[`verify/verify.sh`](verify/verify.sh) builds a throwaway kind cluster at Kubernetes 1.32 with the Flux and Velero CRDs, applies these manifests and, using the ServiceAccount's own token:

1. Runs `kubectl auth can-i` for `get`, `list`, `watch`, `create`, `update`, `patch`, `delete` and `deletecollection` on every resource the API server lists, in `default` and `velero`, and checks it against the rule: readable except Secrets, writable only as granted above. It also checks the never-grants.
2. Dry-runs (server side) each change the policy must allow and each it must deny, for all six Flux kinds, the three workload kinds and Backups, and checks that an admin is not affected.

It needs docker, kind, kubectl, curl, tar and jq, and takes a few minutes. `FM_BREAK=<name>` breaks the manifests first (for example `read-secrets` or `policy-no-flux`); the run must then fail. Run it when you change this directory or add CRDs.

# After the PR merges

1. Wait for Flux: `flux get kustomization firstmate`.
2. Read the token and the cluster CA with an admin kubeconfig:

   ```sh
   kubectl get secret firstmate-token -n default -o jsonpath='{.data.token}' | base64 -d
   kubectl get secret firstmate-token -n default -o jsonpath='{.data.ca\.crt}'
   ```

3. Store the token on firstmate-vm as the VM's README describes (`resources/firstmate-vm/README.md`). Never write it to a file or a command line.
4. Check it from firstmate-vm: `kubectl get pods -A` works, `kubectl get secrets -A` is denied, and `kubectl patch kustomization <name> --type merge -p '{"spec":{"suspend":true}}'` is refused by the policy.

# Revoke

Delete the Secret `firstmate-token` to invalidate the token; Flux recreates it with a new one, so also store the new token on firstmate-vm. Delete the ClusterRoleBindings `firstmate-view`, `firstmate-cluster-scoped`, `firstmate-velero-read`, `firstmate-read-extra`, `firstmate-flux-reconcile`, `firstmate-rollout-restart` and the RoleBinding `firstmate-velero-backup` to remove all access. Flux recreates them, so remove the identity from `clusters/production/infrastructure.yaml` in a PR to make it permanent.
