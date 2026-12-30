# resources/k8s

Provisions and manages the `k8s-main` node (currently the cluster's only node - both
control plane and the sole worker, with no GPU: the RTX 5080 on pve-next is reserved for a future Windows VM).

## Kubernetes version

Pinned in one place: `src/deployment/vars/kube-version.yml` (`kube_version` exact patch,
`kube_minor` minor line, no leading `v`). The pkgs.k8s.io key and repo URLs are
`.../core:/stable:/v{{ kube_minor }}/deb/` - the `v` is part of the path, so add it at the point of use.
Both `prepare.yml` (fresh install) and `upgrade-k8s.yml`
(in-place upgrade) source this file - never hardcode a version elsewhere.

## Deploy paths

Two distinct, separately invokable nx targets exist. Do not conflate them:

- `yarn nx run resource-k8s:deploy` (`scripts/deploy.ts` -> `src/deployment/deploy.yml`) - the
  **fresh** path. Resets any prior kubeadm/CNI/kubelet state first (imports
  `playbooks/reset-k8s.yml`), then provisions/inits a clean cluster. The reset also logs the node
  out of its iSCSI volumes; their data stays on TrueNAS. Safe to (re-)run
  against a brand-new node or one being intentionally rebuilt. `yarn nx run resource-k8s:provision`
  runs this after Terraform-provisioning the VM.
- `yarn nx run resource-k8s:deploy/upgrade` (`scripts/deploy-upgrade.ts` ->
  `src/deployment/deploy-upgrade.yml` -> `playbooks/upgrade-k8s.yml`) - the **upgrade in
  place** path. Never calls `kubeadm reset`. Installs the pinned kubeadm/kubelet/kubectl
  versions and drives kubeadm's own documented per-node upgrade sequence (`kubeadm upgrade
plan` / `apply`, cordon, drain, restart kubelet, uncordon). This is the path to run when
  bumping `kube_version` on the live cluster - never `deploy`/`provision`.
- `yarn nx run resource-k8s:reset` (`scripts/reset.ts` -> `playbooks/reset-k8s.yml`) - standalone
  teardown of kubeadm/CNI/kubelet state without reprovisioning, for manual decommissioning.

Kubernetes only supports upgrading one minor version at a time (kubeadm enforces this) - if
the pinned `kube_version` needs to move more than one minor ahead, that requires repeated
`deploy/upgrade` runs, one minor version per run, updating `kube-version.yml` between each.

## Pending multi-hop upgrade (captain-approved plan, as of 2026-08-16)

Currently pinned: 1.32.13 (last patch on the EOL 1.32 line). Latest stable: 1.36.3. Captain
approved a separate PR per hop rather than one bundled jump. Each hop is its own future
task/PR (not part of this one), in order, re-running the manifest/add-on compatibility audit
before each:

1. 1.32.13 -> 1.33.10
2. 1.33.10 -> 1.34.6
3. 1.34.6 -> 1.35.3
4. 1.35.3 -> 1.36.3

At the final hop (1.36.3), also bump Flannel v0.26.4 -> v0.28.x (compatible with every
intermediate line, so no rush to move it earlier). Confirm each target's exact latest patch again at hop time - these drift.

# Update The etcd Backup Image At Each Kubernetes Upgrade

The CronJob `etcd-backup` (`infrastructure/base/etcd-backup/cronjob.yaml`) runs `registry.k8s.io/etcd` in three init containers (`snapshot`, `check`, `restore-check`). At each `kube_version` hop, set every etcd image in it to the etcd tag kubeadm pins for it (`kubeadm config images list --kubernetes-version <version>`, currently `3.5.24-0` for 1.32). Check it at every hop in the order the README lists, 1.34 included. The image must contain `etcdutl`.

# Add The Storage NIC With `vm-plan` And `vm-apply`, Never `provision`

`yarn nx run resource-k8s:provision` runs the deploy playbook, which resets kubeadm. The second NIC (storage network) is added to the live VM with Terraform only: `vm-plan` (read-only) then `vm-apply`, both refusing a plan that changes anything but the network, or the bridge or model of an existing NIC. The cable-dependent checks wait for `STORAGE_LINKS_CABLED=confirmed`, which only the captain sets. See the README, Storage network.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
