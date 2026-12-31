# Phone-approved CI isolation job

This check reads the router and runs the existing runner and host isolation checks. It is the job `ci:network-isolation` of the [reviewed job list](../../../../scripts/bin/home-ops-jobs.md), which runs from firstmate after the run is approved on a phone. `--input` takes the addresses the CI network admits, the MacBook Pro's and then firstmate's, as `unifi:ci-verify` does. The check never changes `C4_RUNNER_LINUX`.

The run needs, in `home-ops`, the router fields that `unifi:ci-verify` reads, with its certificate fingerprint, and firstmate's keys and host keys for `k8s-main` and the CI cluster (`k8s-main-firstmate-ssh` and `k8s-ci-firstmate-ssh`, which [`set-up-firstmate-keys`](../../../../scripts/bin/set-up-firstmate-keys) saves). The job succeeds only when every step ran and the verdict is passed. A target that answered and an unproven result both end with `STAGE=JOB`.

[`phone.py`](phone.py) starts the check. It reads the six values `host`, `username`, `password`, `k8s`, `nodeHost` and `nodeName` through the job's `op` and runs [`job.py`](job.py) with them in the same process. It reads `/etc/rancher/k3s/k3s.yaml` on the CI machine over the same pinned SSH login the host check uses, and builds its own kubeconfig from the certificate authority and client pair that file embeds, for the pinned address. Nothing else in the remote file is used. That kubeconfig is held in memory and goes with the run's process. No password or private key is an argument or is written to disk. The check refuses a missing agent, a service token in its environment, a wrong router pin or a router plan that proposes a change.

The job returns only its receipt. Each run keeps what the check said (`job.log`) and its records (`evidence/`) on firstmate, in a new private folder under `~/.local/state/home-ops/ci-isolation/`. A failed run's `job.log` names the step it stopped at, with the reason where that is fixed text. That line never quotes an address or a secret.

The router session reads the plan, verifies the CI rules, and inventories networks, clients and TCP and UDP forwards. It uses the repository storage subnet and NAS address when the storage network is VLAN-only. It stops on unsupported, missing, ambiguous or over-limit data. Dynamic forwarding must be off: `upnp_enabled` and `upnp_nat_pmp_enabled` in the controller's `usg` setting are `false`, and so is any other NAT-PMP flag or `upnp` setting the controller reports. It samples each home network within fixed limits and a 90-second discovery limit. A UDP forward ends the run as unproven.

The job creates one temporary CI runner-template pod, transfers the private inventory through its standard input and removes the pod after the observation. It then uses the production node's SSH key for a control before, the CI host's key for the host probe, and the production node's key for a control after. The controls must reach every target, including the NAS storage port. The host must reach the public target. The existing verifier requires the same inventory and a 15-minute bracket. A missing control or a failed check is unproven.

`resource-windows-ci:probe` also uses [`control_agent.py`](control_agent.py), for the storage target's controls alone. [`set-up-firstmate-keys`](../../../../scripts/bin/set-up-firstmate-keys) installs it on `k8s-main`, with the probe and the target in it, as the one command of that account's key, and [`storage_control.py`](storage_control.py) calls it.

The control and host commands embed the checked-in probe in their fixed command text; their input cannot supply executable code. They use memory-backed files on their respective Linux hosts and leave no inventory or probe file on those hosts. The job keeps address-free observation records and a verification transcript in the run's evidence folder. It records a private pod cleanup handle before creation and removes it only after acknowledged creation and confirmed deletion. If creation or deletion is uncertain, it reports cleanup as unconfirmed and retains the handle for recovery. The launcher owns cleanup of the private SSH agent and its keys. The job's outer limit is 25 minutes; individual operations have shorter limits, and the verifier keeps the 15-minute control window.

While any run's `evidence/pod-cleanup.json` remains, no new run starts: it ends with `STAGE=JOB` and makes no folder. The handle names the pod and its namespace, and an agent on firstmate reads that name out for the operator. A failed create acknowledgement can leave a pod after an earlier delete returned not found, so keep the handle until the pod has been checked.

To recover, the operator uses the CI cluster's kubeconfig that `resource-k8s-ci:deploy` [writes on the MacBook Pro](../../../../resources/k8s-ci/README.md#run-order), from the repository there; an agent does not run these:

```sh
kubectl --kubeconfig resources/k8s/._secrets/ci/.kube/config -n arc-runners get pod <name>
kubectl --kubeconfig resources/k8s/._secrets/ci/.kube/config -n arc-runners delete pod <name> --ignore-not-found
```

Once `get pod` answers not found, the operator says so and approves removing the handle. An agent on firstmate then removes that run's `evidence/pod-cleanup.json`, the one that names this pod, and nothing else.

The CI-host check captures its own TCP probes on their common interface. A target is blocked only when its probe is seen leaving, no response shows it was reached, the capture reports no drops, and a public control is seen in both directions before and after. An XDP attachment, missing capture or unreadable check leaves isolation unproven. Runner-pod observations are separate.

## Reading the router fields

The job `ci:router-fields` of the [reviewed job list](../../../../scripts/bin/home-ops-jobs.md) reads the router and changes nothing. `--input` takes the same addresses as `ci:network-isolation`. It signs in once and, for each rule that the isolation run puts on the router's data, prints `accepted`, `refused` or `missing`. `missing` means that a field, record or list the rule reads is absent. It judges every rule, also after one is refused, with the same code the run uses. It also prints which fields are present, and whether a VPN network or a second WAN network exists. The output holds fixed names only, never a value, a network's name or an address. It does describe the live router, so keep it out of public text.

An accepted result does not show that the next isolation run passes. The read connects to no home device and no router address, so it cannot show that each home range has a sampled device that answers, or that each router address answers. It also shows nothing about the runner pod, the CI host, the two SSH controls or the storage path.

## Rehearsal

Run `bash infrastructure/base/arc/isolation-job/tests/rehearse.sh` from the repository. The test runs the job in a network-isolated container with disposable command stand-ins. It checks the success path, UDP stop, SSH and pod failures, both controls, pod cleanup and the refusal to start while a cleanup handle remains. Run `scripts/tests/home-ops-ci-isolation-journey.sh` when the job, its entry or the launcher changes: it runs the entry with the real launcher, systemd, Nx and OpenSSH. The existing `ci-probe.test.ts` exercises the actual probe against disposable TCP endpoints and a firewall. Neither rehearsal contacts the live router, cluster or hosts.
