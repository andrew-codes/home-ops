# resources/fluxcd

Bootstraps and self-manages Flux on the production cluster.

## How Flux is managed here

`yarn nx run resource-fluxcd:provision` (`scripts/provision.ts`) runs
`flux bootstrap github` with `--namespace=default`, `--path=clusters/${env}`, the `--branch`
that `gotk-sync.yaml` names and the `--version` at the top of `gotk-components.yaml`,
against the cluster in `resources/k8s/._secrets/${env}/.kube/config`. The installed `flux` CLI must
be of that version's minor release: a newer minor release refuses it.
The branch is normally `flux-manifests`, a copy of the three manifest folders of `main`
([README](../../README.md#flux-manifests-branch)). The `GitRepository`/`Kustomization`
pair in `clusters/<env>/default/gotk-sync.yaml` (both named `default`, in the `default`
namespace, not `flux-system`) clones it, and the `default` Kustomization
applies `clusters/production`, including its own `gotk-components.yaml`.

`flux bootstrap` commits to the branch it is given, and the next copy from `main`
overwrites what it wrote. So change `gotk-components.yaml` and `gotk-sync.yaml` by pull
request to `main`, never by bootstrap. To upgrade Flux, regenerate the components with
the new release's CLI and merge the result:

```bash
flux install --version=vX.Y.Z --namespace=default \
  --components-extra=image-reflector-controller,image-automation-controller \
  --export > clusters/production/default/gotk-components.yaml
```

`gotk-components.yaml` is replaced wholesale, never hand-edited, so its CRDs and
controller images always come from one upstream Flux release.

## The GitOps install lives in namespace `default`

`flux` CLI commands run without `-n default` default to `flux-system`, where this repository's install is
not: always pass `-n default` (or `--all-namespaces`) when diagnosing this cluster.

## Recovering a source-controller crash loop from CRD/controller drift

Symptom: `source-controller` crash-loops on `unable to start manager` /
`no matches for kind "OCIRepository" in version "...vX"` - the running controller
image expects an API version its installed CRD no longer serves (or vice versa).

Because `gotk-components.yaml` is only ever replaced atomically, this is not a bad
commit - `git log -- clusters/production/default/gotk-components.yaml` will show the
CRDs and controller images already match at the tip. First confirm that the crash-looping
controller is the one in `default`. A crash loop there would
be live-cluster state that fell out of sync with git, most often because an apply of
`gotk-components.yaml` (self-managed reconcile, or a manual `kubectl apply`/
`flux bootstrap` rerun) was interrupted partway through, applying the CRDs before the
Deployments. Since a crashed source-controller cannot fetch the repo to reconcile
itself back to the committed state, this is a deadlock GitOps cannot resolve on its
own.

Fix (for the `default` install only): rerun `yarn nx run resource-fluxcd:provision`.
`flux bootstrap` applies CRDs and controllers directly (not via the cluster's own
broken reconciler) and is idempotent - safe to rerun any time to force the live
cluster back into lockstep with the committed manifests. Confirm recovery with
`flux get sources oci -n default` and `flux get kustomizations -n default`.

## A field removed from git can still fail validation forever if the live object owns it under another manager

Symptom: a Kustomization keeps failing dry-run apply with a Kubernetes API validation
error (e.g. `Deployment.apps "<name>" is invalid: spec.strategy.rollingUpdate:
Forbidden: may not be specified when strategy type is Recreate`) even after the
offending field has been removed from every manifest and layer in git -
`kubectl kustomize <path>` for the exact path the Kustomization applies renders
clean, with no trace of the field anywhere in the tree (`grep -rn <field> .`).

This happens because Kubernetes API validation runs on the _server-side merged_
object, not on what your patch alone contains. Omitting a field from the applied
config only prunes it from the live object if the applier's own field manager
already owns that field. If the field was last set by a different manager (a
`kubectl apply`/`kubectl edit` predating the current bootstrap, an old
non-server-side-apply write, another controller), Server-Side Apply has nothing to
prune - the field manager reconciling from git never "owned" it, so the stale
value stays on the live object and the merged result keeps failing the same
validation on every reconcile, indefinitely. Git alone cannot fix this: there is no
content you can commit that instructs the API server to strip a field owned by a
manager you aren't.

Confirmed live (home-assistant, 2026-08-27): the sibling field this validation
pairs with can be stale too, and because Flux's apply is rejected as one atomic
unit, _neither_ field ever lands - the `type` change in the new git revision
(`Recreate`) doesn't get applied either, so `kubectl get` on the live object still
shows the _old_ `type` (`RollingUpdate`), not the new one from git. Don't assume
the type field already matches git just because it's not the one in the error
message.

Confirm this is the mechanism (not a missed overlay) before concluding it's
live-object drift:

```bash
kubectl kustomize <kustomization-path>          # full rendered manifest is clean
grep -rn <field-name> .                         # zero hits repo-wide
kubectl get <kind> <name> -n <ns> -o yaml        # live object: check BOTH strategy.type and the forbidden field
kubectl get <kind> <name> -n <ns> --show-managed-fields -o json \
  | jq '.metadata.managedFields[] | select(.fieldsV1 | tostring | contains("<field>"))'
```

Fix: a one-time out-of-band patch that sets both the new `type` _and_ nulls the
forbidden field **in the same merge patch**, so the live object never passes
through an invalid intermediate state and the whole change lands atomically
(needs live cluster access - not something a git commit can do):

```bash
kubectl -n <ns> patch <kind> <name> --type merge -p '{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}'
```

Then let the next scheduled or manual reconcile apply cleanly:

```bash
flux reconcile kustomization <name> -n default --with-source
kubectl -n default describe kustomization <name>   # expect no validation error
```

## Per-environment manifests must stay in lockstep with the CRD versions they bootstrap

`infrastructure/<env>/*` and `deployments/<env>/*` are hand-maintained, per-cluster
copies (not templated) - a Flux CRD/controller version bump in
`gotk-components.yaml` does not update `apiVersion`s already committed
under `infrastructure/`/`deployments/`. When bumping the Flux release, grep for
stale `source.toolkit.fluxcd.io`/`helm.toolkit.fluxcd.io` versions across those
trees (compare against `spec.versions` in `gotk-components.yaml`) and cross-check
each `clusters/<env>/*.yaml` Kustomization `path:` still resolves - both have drifted
silently before (see `infrastructure/production/traffic-manager`, added back after
its Kustomization path pointed at a directory that never existed).

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
