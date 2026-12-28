# Trivy Operator

Trivy Operator scans cluster workloads for image vulnerabilities and exposed secrets, and assesses Kubernetes configuration and RBAC. The dashboard is **Trivy Operator Dashboard** in Grafana. The operator and its Trivy server run in `trivy-system`; the server uses an `emptyDir` cache and does not depend on the storage link. SBOM generation and node infrastructure assessment are disabled. No node scan job reads etcd data or node keys.

The dashboard vendors Grafana.com dashboard 17813, revision 2. Local changes add the fixable-CVE table, bind VictoriaMetrics, include both RBAC and configuration report scopes, preserve image identities and adjust table wrapping and secret-count scaling. Keep these changes when updating the upstream dashboard.

## Severity of a finding

Trivy Operator 0.37.0 looks up a finding's rating by Trivy's severity source. Trivy leaves that source empty when neither the package's own source nor NVD has rated the finding, and the operator then stores Unknown, even though another source rated it ([trivy-operator#3022](https://github.com/aquasecurity/trivy-operator/issues/3022)). An Unknown finding does not reach the alert or count in the dashboard's fixable-CVE table.

`trivy.configFile` in `helm-release.yaml` therefore gives Trivy a fixed `severity-source` order: GitHub's advisory database (`ghsa`) first, then NVD, then every other source Trivy knows. Each finding that any listed source rated gets a stored rating. A finding no source rated stays Unknown. The order does not reproduce Trivy's own choice: a finding can be stored higher or lower than Trivy's default rating. The report does not record which source gave the rating. To reproduce a stored rating, scan the image with the pinned Trivy and the deployed order (`--vuln-severity-source` with the list from `helm-release.yaml`, comma separated), then read `SeveritySource` and `VendorSeverity` in its JSON output. Without that order, Trivy picks its own source and can show another rating. The dashboard's fixable-CVE table counts CVEs per image; query `trivy_vulnerability_id` in Grafana to see which CVEs they are.

`apps/alerting/scripts/test-trivy-severity-sources.sh`, part of the alerting tests, fails when the list and the pinned Trivy's sources differ. A name Trivy does not know makes every scan job exit with a flag error, so update the list with a Trivy upgrade that changes its sources. Remove the list, its test and any pause only it needed once an operator release fixes the issue.

A report keeps its stored ratings until the operator scans the image again, after the report is a day old.

## Images and scraping

The operator and scanner images are pinned by digest. Scanner jobs are limited to two at a time. vmagent scrapes the operator every minute and keeps only Critical and High per-CVE series; the vulnerability summary still includes all severities. Kube-state-metrics reads cluster and namespaced RBAC reports and exposes each check separately, using the report's owner name. This keeps hashed role names identifiable and ensures an exception does not hide a different finding on the same role.

## Alerts

The security rules alert on fixable Critical CVEs, Critical image secrets, High asymmetric private keys, and Critical configuration or RBAC findings. Trivy classifies its private-key rule as High. A fixed package version does not guarantee that a rebuilt image is available. Security incidents create a Jira work item and send a normal notification, repeated daily until resolved. Alerts stay firing for two hours after their series disappears, to bridge the report refresh. `TrivyReportsMissing` detects the complete absence of image vulnerability reports, not an individual workload whose report has gone stale.

A finding is a signal to inspect its report and workload, not proof that the finding is exploitable. For an exposed secret, treat it as compromised. For a CVE, upgrade or rebuild the image when a fixed image is available. Check the operator, scanner jobs and target health when reports are missing.

## RBAC findings already accounted for

Trivy's Critical RBAC checks flag some existing permissions that the installed controllers use. The alert rule excludes only the role and check pairs below. A different Critical check on one of these roles still alerts. These exceptions do not remove permissions or eliminate their security risk; review them when the associated service or chart changes.

| Role | Checks | Why the permission exists |
| --- | --- | --- |
| `cluster-admin` | `AVD-KSV-0044`, `AVD-KSV-0046` | Kubernetes' built-in administrator role has broad permissions. |
| `admin`, `edit` | `AVD-KSV-0041`, `AVD-KSV-0046` | Kubernetes aggregates workload-management permissions, and the wildcard rules of installed charts, into its standard roles. |
| `system:aggregate-to-edit` | `AVD-KSV-0041` | Kubernetes aggregates workload-management permissions into its standard roles. |
| `view` | `AVD-KSV-0046` | Kubernetes aggregates the read rules of installed charts, some with wildcard resources, into its standard read role. |
| `system:node`, `system:controller:legacy-service-account-token-cleaner`, `kube-state-metrics`, `secrets-unsealer` | `AVD-KSV-0041` | These existing roles read or manage Secrets for node, token cleanup, metrics or sealed-secret reconciliation. |
| `system:kube-controller-manager` | `AVD-KSV-0041`, `AVD-KSV-0046` | The Kubernetes controller manager operates across resource types. |
| `system:controller:namespace-controller`, `system:controller:generic-garbage-collector`, `system:controller:resourcequota-controller`, `system:controller:horizontal-pod-autoscaler` | `AVD-KSV-0046` | These built-in controllers discover or manage resources across API groups. |
| `crd-controller-default` | `AVD-KSV-0041`, `AVD-KSV-0046` | Flux reconciles cluster resources and Secrets. |
| `flux-edit-default`, `flux-view-default` | `AVD-KSV-0046` | Flux aggregates access to its custom resources. |
| `vmoperator-victoria-metrics-operator` | `AVD-KSV-0041`, `AVD-KSV-0045`, `AVD-KSV-0046`, `AVD-KSV-0050` | The metrics operator reconciles monitoring resources and their RBAC. |
| `cert-manager-cainjector` | `AVD-KSV-0041`, `AVD-KSV-0114` | cert-manager's CA injector reads CA Secrets and writes CA bundles into webhook configurations. |
| `cert-manager-controller-certificates`, `cert-manager-controller-challenges`, `cert-manager-controller-clusterissuers`, `cert-manager-controller-issuers`, `cert-manager-controller-orders` | `AVD-KSV-0041` | cert-manager stores issued certificates and ACME account keys in Secrets. |
| `traefik-gateway` | `AVD-KSV-0041` | Traefik reads the TLS certificate Secrets its Gateway listeners serve. |
| `velero` namespace `Role/velero-server` | `AVD-KSV-0044`, `AVD-KSV-0112` | Velero needs broad access to back up and restore resources. |

The list matches the Critical RBAC findings the production cluster reported after deployment. Review new findings when a chart adds or changes roles. Do not add an entire role to the exceptions: record each reviewed check separately.

## Private images and accepted vulnerabilities

The operator does not have global Secret or ServiceAccount access. Its `regcred` Secret in `trivy-system` supplies private registry credentials. After rotating that registry credential, regenerate just this namespace's sealed copy with the repository generator:

```sh
OP_VAULT=home-ops yarn nx generate @ha/secrets:seal production --target=trivy-regcred
```

The targeted generator reads the existing registry item and updates only the Trivy namespace's sealed credential and kustomization. A full production seal regenerates both namespace-scoped copies, including during sealing-key recovery. Never commit unsealed credentials.

The chart's `.trivyignore.yaml` is the accepted-risk list, set in `helm-release.yaml` under `trivy.ignoreFile`. Add an entry only after review, with its reason and, when the risk ends on a known date, its expiry; remove it when the risk no longer applies. Unfixed vulnerabilities remain visible in the dashboard and reports, but do not trigger the fixable-CVE alert.

One accepted finding is in that list: the example key in the PostgreSQL image (`secrets`, id `private-key`, path `/etc/ssl/private/ssl-cert-snakeoil.key`). Debian generates this key at image build, so every public copy of the image has the same key, and PostgreSQL runs with ssl off. The path must start with `/`. The entry has no expiry because no release removes the key from the image; it is reviewed again when the PostgreSQL image changes.

Reviewed vulnerabilities that are still fixable are paused in the alert, not in this file. `CriticalImageFinding` in [`deployments/production/alerting/trivy-vmrules.yaml`](../../../deployments/production/alerting/trivy-vmrules.yaml) skips a CVE only for the image it was reviewed on, and each group ends by itself on its date (local midnight):

- **Until 2027-01-31:** Home Assistant, Z-Wave JS UI and imgproxy.
- **Until 2027-03-31:** kube-apiserver, kube-controller-manager, kube-scheduler, kube-proxy, etcd, CoreDNS, both Flannel images, Flux kustomize-controller and the PostgreSQL image.

The alert lists the exact CVEs of each image from the live metric, and the findings in the two lists below from scans. A new CVE on a paused image, or a listed CVE on another image, still alerts, and the findings come back when the date passes. Add a CVE to a group only after review, and set the group's date to the time the fix is due.

Four findings from the December 24 scans are paused until their images' dates, once reviewed. The live metric did not list them because the operator stored them as Unknown (see [Severity of a finding](#severity-of-a-finding)). The scans are of Home Assistant 2026.12.2, 2026.12.3 and dev, and of the kustomize-controller v1.9.5 that the cluster runs:

- **Home Assistant, CVE-2026-115490 and CVE-2026-116375** (package `mbedtls3`, 3.6.7-r0, fixed in 3.6.8-r0), paused until 31 January 2027. Both are flaws in Mbed TLS's TLS 1.3 handshake code: [CVE-2026-115490](https://mbed-tls.readthedocs.io/en/latest/security-advisories/mbedtls-security-advisory-2026-11-tls-version-confusion/) lets a malicious server make a client complete a handshake with zero keys, and [CVE-2026-116375](https://mbed-tls.readthedocs.io/en/latest/security-advisories/mbedtls-security-advisory-2026-11-tls-1-3-hrr-can-bypass-sni/) lets a HelloRetryRequest bypass SNI-based client authentication. The review checked the Home Assistant 2026.12 image at its current digest, `sha256:fa89e5dd48140095bf5294949a4c8fdf5fd1bcf25bd2ef5b94638a68a140bbae`, which is the digest the tag points to. In that image, `libmbedtls` is the only library that holds the flawed handshake code. No other file in the image links it, and no file names it, so nothing loads it at run time by name. The programs that use Mbed TLS link only `libmbedcrypto`: ffmpeg with its `libavformat`, `libavdevice` and `libavfilter` libraries and the `ffprobe` program, `librist`, and `pianobar`. `libmbedcrypto` holds the crypto functions and not the handshake code. The flaws are not reached whatever Home Assistant is configured to stream, and settings kept in Home Assistant itself do not change that. The earlier local image at digest `sha256:03c0f60f78b6957be16883a996aca11ba3b8bb9cdde4110e6f926a85cdcb2c6d` shows the same result. A later image that links `libmbedtls` needs a new review before the date.
- **Home Assistant, CVE-2026-123158** (package `openssh`, 10.3_p1-r1, fixed in 10.3_p1-r2), paused until 31 January 2027. The flaw is in `sshd`, and the image carries only the `openssh-client-*` and `openssh-keygen` packages, which the scan flags. An `openssh-server` package with the same version would be flagged too, so the server is not installed. The flaw is not reached.
- **kustomize-controller, CVE-2026-123158** (package `openssh`, 10.2_p1-r0 in v1.9.5, fixed in 10.2_p1-r1), paused until 31 March 2027. The same reasoning applies: only client packages are flagged. v1.10.3 carries openssh 10.3_p1-r2 with no finding, so the Flux upgrade clears it.

Six findings on the reviewed image versions, which Trivy rates Medium on its own, are stored as Critical because of the `severity-source` order. The review covered CoreDNS v1.11.3, Flannel v0.26.4, the Flannel CNI plugin v1.6.2-flannel1 and imgproxy v3.31.4. A pause names an image and a CVE, not a version, and lasts until its image's date:

- **CoreDNS and both Flannel images, CVE-2025-22871** (Go standard library, fixed in 1.23.8), paused until 31 March 2027. Go's HTTP server accepts a bare line feed in chunked request bodies, which allows request smuggling only behind a proxy that reads the same bytes differently. No proxy stands in front of these images' web endpoints: no Ingress or tunnel route points at them, and the only Kubernetes Service among them is cluster DNS. The `home-guard` pod also uses the Flannel image and runs a shell script, not flanneld.
- **imgproxy, CVE-2026-8376, CVE-2026-13221 and CVE-2026-42496** (`perl-base`), paused until 31 January 2027. imgproxy does not run Perl. CVE-2026-42496 is in the `Archive::Tar` module, which the image does not carry, and CVE-2026-8376 affects 32-bit builds only. Updating imgproxy to 4.x clears all three.

## Checking the deployment

From the operator's approved cluster-access environment, check the `trivy-system` pods and the `trivy-operator` vmagent target. Inspect `VulnerabilityReport`, `ExposedSecretReport`, `ConfigAuditReport`, `ClusterConfigAuditReport`, `RbacAssessmentReport` and `ClusterRbacAssessmentReport` resources for individual findings. Cluster role checks are also available as `kube_trivy_cluster_rbac_check_success`. The dashboard's fixable-CVE table groups findings by image registry, repository and tag. One image incident covers fixable critical CVEs and exposed secrets together. Jira keeps the original incident description, so use the dashboard and reports for current findings.
