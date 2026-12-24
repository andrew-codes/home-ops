#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155
# The volume table: what each unit is made of. Sourced, never run.
#
# A unit is one PVC, or the PVCs that one workload mounts together
# (couch-colors). load_volume NAME sets these variables:
#
#   V_PVCS          PVC names in the unit
#   V_MANIFEST      repo file holding the PVC manifests (empty when generated)
#   V_GENERATED     "grafana" or "postgres" when the script builds the PVC
#   V_KUSTOMIZATION Flux Kustomization to suspend while the volume moves
#   V_EXTRA_KS      more Kustomizations to suspend (the Home Assistant one)
#   V_HELMRELEASE   HelmRelease to suspend (grafana)
#   V_SCALE         workloads to scale to 0 (kind/name), in this order
#   V_PAUSE         operator custom resource to pause (VMSingle, VLSingle)
#   V_STS           StatefulSet whose volumeClaimTemplate changes (postgres)
#   V_STOP_FIRST    workloads that must stop before V_SCALE (Home Assistant)
#   V_RECREATE      Deployments the PR switches to the Recreate strategy; quiesce
#                   patches the live ones first (see phase_quiesce)
#   V_STATIC_PV     name of a static PV the PR adds (home-assistant-config): the new
#                   volume is that PV, not a new storage class
#   V_NEW_CLASS     storageClassName the new PVC has (default truenas-iscsi)
#   V_NEW_ACCESS    access mode of the new PVC (default ReadWriteOnce)
#   V_PLAIN_ATTRS   1 copies without ACLs and xattrs (an NFSv4 ACL dataset)
#   V_VERIFY        full (every file checksummed) or sample
#   V_VELERO        yes when the unit has PVCs in the Velero offsite scope
#   V_VELERO_PVCS   the PVCs of the unit that are in that scope (default: all of V_PVCS)
#   V_GITCHECK      repo file that must say truenas-iscsi on main before cutover
#   V_TARGET_SIZE   size when V_GENERATED (else read from the manifest)

VOLUME_ORDER=(
  remodel-gallery-captures
  grafana
  asset-catalog-data
  ps5-config
  couch-colors
  homebox-data
  golinks-data
  victoria-logs-data
  victoria-metrics-data
  mqtt-data
  zwave
  home-assistant-config
  home-assistant-postgres
)

# Units whose volume was made on truenas-iscsi, so there is no old volume to copy from or to go back to.
# portal-cutover.sh recycles them with the rest. migrate-volume.sh and preflight.sh must refuse them: the move
# would stop the app first, and then find nothing to copy.
MADE_ON_ISCSI=(
  control4-licenses-data
)

# Units whose PVC the repo no longer declares, so Flux prunes it and the retained volume stays on TrueNAS until it is
# removed. portal-cutover.sh recycles them, and migrate-volume.sh and preflight.sh refuse them, since they are not in
# VOLUME_ORDER. Their case in load_volume keeps the PVC and manifest that the recycle needs.
RETIRED_FROM_GIT=(
  home-assistant-app-daemon-config
)

load_volume() {
  V_PVCS="" V_MANIFEST="" V_GENERATED="" V_KUSTOMIZATION="" V_EXTRA_KS="" V_HELMRELEASE=""
  V_STATIC_PV="" V_NEW_CLASS="truenas-iscsi" V_NEW_ACCESS="ReadWriteOnce" V_PLAIN_ATTRS=0 V_SCALE="" V_RECREATE="" V_PAUSE="" V_STS="" V_STOP_FIRST="" V_VERIFY="sample" V_VELERO="no" V_VELERO_PVCS="" V_GITCHECK="" V_TARGET_SIZE=""
  case "$1" in
    remodel-gallery-captures)
      V_PVCS="remodel-gallery-captures"
      V_MANIFEST="deployments/production/remodel-gallery/volumes.yaml"
      V_KUSTOMIZATION="remodel-gallery"
      V_SCALE="deployment/remodel-gallery"
      V_RECREATE="deployment/remodel-gallery"
      ;;
    grafana)
      V_PVCS="grafana"
      V_GENERATED="grafana"
      V_TARGET_SIZE="1Gi"
      V_KUSTOMIZATION="grafana"
      V_HELMRELEASE="grafana"
      V_SCALE="deployment/grafana"
      V_VERIFY="full"
      V_GITCHECK="deployments/base/grafana/helm-release.yaml"
      ;;
    asset-catalog-data)
      V_PVCS="asset-catalog-data"
      V_MANIFEST="deployments/production/asset-catalog/volumes.yaml"
      V_KUSTOMIZATION="asset-catalog"
      V_SCALE="deployment/asset-catalog"
      V_RECREATE="deployment/asset-catalog"
      ;;
    ps5-config)
      V_PVCS="ps5-config"
      V_MANIFEST="deployments/base/ps5/volumes.yaml"
      V_KUSTOMIZATION="ps5"
      V_SCALE="deployment/ps5"
      V_VERIFY="full"
      V_VELERO="yes"
      ;;
    couch-colors)
      V_PVCS="couch-colors-data couch-colors-votes"
      V_MANIFEST="deployments/production/couch-colors/volumes.yaml"
      V_KUSTOMIZATION="couch-colors"
      V_SCALE="deployment/couch-colors"
      V_VELERO="yes"
      V_VELERO_PVCS="couch-colors-votes"
      ;;
    homebox-data)
      V_PVCS="homebox-data"
      V_MANIFEST="deployments/production/homebox/volumes.yaml"
      V_KUSTOMIZATION="homebox"
      V_SCALE="deployment/homebox"
      V_RECREATE="deployment/homebox"
      V_VELERO="yes"
      ;;
    golinks-data)
      V_PVCS="golinks-data"
      V_MANIFEST="deployments/production/golinks/volumes.yaml"
      V_KUSTOMIZATION="golinks"
      V_SCALE="deployment/golinks"
      V_RECREATE="deployment/golinks"
      V_VELERO="yes"
      ;;
    victoria-logs-data)
      V_PVCS="victoria-logs-data"
      V_MANIFEST="deployments/base/logs/volumes.yaml"
      V_KUSTOMIZATION="logs"
      V_PAUSE="vlsingle.operator.victoriametrics.com/vlsingle"
      V_SCALE="deployment/vlsingle-vlsingle"
      ;;
    victoria-metrics-data)
      V_PVCS="victoria-metrics-data"
      V_MANIFEST="deployments/base/metrics/volumes.yaml"
      V_KUSTOMIZATION="metrics"
      V_PAUSE="vmsingle.operator.victoriametrics.com/vmsingle"
      V_SCALE="deployment/vmsingle-vmsingle"
      ;;
    home-assistant-app-daemon-config)
      V_PVCS="home-assistant-app-daemon-config"
      V_MANIFEST="deployments/base/home-assistant/volumes.yaml"
      V_KUSTOMIZATION="home-assistant"
      V_SCALE=""
      V_VERIFY="full"
      V_VELERO="yes"
      ;;
    mqtt-data)
      V_PVCS="mqtt-data"
      V_MANIFEST="deployments/base/mqtt/volumes.yaml"
      V_KUSTOMIZATION="mqtt"
      V_SCALE="deployment/mqtt"
      V_RECREATE="deployment/mqtt"
      V_VERIFY="full"
      V_VELERO="yes"
      ;;
    zwave)
      V_PVCS="zwave"
      V_MANIFEST="deployments/base/zwavejs/volumes.yaml"
      V_KUSTOMIZATION="zwavejs"
      V_SCALE="deployment/zwavejs"
      V_RECREATE="deployment/zwavejs"
      V_VERIFY="full"
      V_VELERO="yes"
      ;;
    home-assistant-config)
      # Stays NFS, but moves from the Synology to TrueNAS: a static PV on the
      # fixed dataset fast/nfs/home-assistant-config, which the apps/truenas
      # play creates and shares (NFS for the node, SMB for the captain).
      V_PVCS="home-assistant-config"
      V_MANIFEST="deployments/base/home-assistant/volumes.yaml"
      V_STATIC_PV="home-assistant-config-truenas"
      V_NEW_CLASS=""
      V_NEW_ACCESS="ReadWriteMany"
      V_PLAIN_ATTRS=1
      V_KUSTOMIZATION="home-assistant"
      V_SCALE="deployment/home-assistant"
      V_VERIFY="full"
      ;;
    home-assistant-postgres)
      V_PVCS="data-home-assistant-postgres-0"
      V_GENERATED="postgres"
      V_TARGET_SIZE="20Gi"
      V_KUSTOMIZATION="home-assistant-db"
      V_EXTRA_KS="home-assistant"
      V_STOP_FIRST="deployment/home-assistant"
      V_SCALE="statefulset/home-assistant-postgres"
      V_STS="home-assistant-postgres"
      V_VERIFY="full"
      V_GITCHECK="deployments/base/home-assistant-db/statefulset.yaml"
      ;;
    control4-licenses-data)
      V_PVCS="control4-licenses-data"
      V_MANIFEST="deployments/production/control4-licenses/volumes.yaml"
      V_KUSTOMIZATION="control4-licenses"
      V_SCALE="deployment/control4-licenses"
      V_VELERO="yes"
      ;;
    *) return 1 ;;
  esac
  if [ "$V_VELERO" = yes ] && [ -z "$V_VELERO_PVCS" ]; then V_VELERO_PVCS="$V_PVCS"; fi
}

# Where the "keep" decisions live: PVCs that are NOT moved on purpose.
STAYS_ON_NFS="home-assistant-config"
