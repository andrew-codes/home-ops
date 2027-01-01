# Phone-approved CI isolation job

This check reads the router's CI block rules back, then runs the runner and host isolation checks against a short
fixed list of home addresses, one TCP port each. A pass says those rules read back as intended and no listed port
answered from the runner or the CI machine. It claims nothing about other ports or devices, forwarded ports or
ports opened by UPnP.

The list, built by [`../targets.py`](../targets.py):

- the router (`unifi/ip`), port 443;
- `pve-next` and `pve-node-2`, port 22;
- `k8s-main`, port 22, or 6443 when 22 is closed;
- the NAS (`truenas/ip`), the first of ports 22, 443 and 80 that answers;
- the NAS on the storage network, port 3260.

It is the job `ci:network-isolation` of the [reviewed job list](../../../../scripts/bin/home-ops-jobs.md), which runs from firstmate after the run is approved on a phone. `--input` takes the addresses the CI network admits, the MacBook Pro's and then firstmate's, as `unifi:ci-verify` does. The check never changes `C4_RUNNER_LINUX`.

The run needs, in `home-ops`, the router fields that `unifi:ci-verify` reads, with its certificate fingerprint, and firstmate's keys for `k8s-main` and the CI cluster (`k8s-main-firstmate-ssh` and `k8s-ci-firstmate-ssh`, which [`set-up-firstmate-keys`](../../../../scripts/bin/set-up-firstmate-keys) saves) and both machines' host keys. The CI machine's is `k8s-ci-firstmate-ssh/host-key`. `k8s-main`'s is `k8s/ssh-host-key` or, while that is missing or empty, `k8s-main-firstmate-ssh/host-key`. The job succeeds only when every step ran and the verdict is passed. A target that answered and an unproven result both end with `STAGE=JOB`.

[`phone.py`](phone.py) starts the check. It reads the eight values `host`, `username`, `password`, `k8s`, `nodeHost`, `nodeName`, `pveNext` and `nas` through the job's `op` and runs [`job.py`](job.py) with them in the same process. It reads `/etc/rancher/k3s/k3s.yaml` on the CI machine over the same pinned SSH login the host check uses, and builds its own kubeconfig from the certificate authority and client pair that file embeds, for the pinned address. Nothing else in the remote file is used. That kubeconfig is held in memory and goes with the run's process. No password or private key is an argument or is written to disk. The check refuses a missing agent, a service token in its environment, a wrong router pin or a router plan that proposes a change.

The job returns only its receipt. Each run keeps what the check said (`job.log`) and its records (`evidence/`) on firstmate, in a new private folder under `~/.local/state/home-ops/ci-isolation/`. A failed run's `job.log` names the step it stopped at, with the reason where that is fixed text. A router check that refuses names each rule that failed or was not checked, from the fixed names in [`rule-names.json`](../../../../apps/unifi/src/ci/rule-names.json). That line never quotes an address or a secret.

The router session checks that the CI plan has nothing to change and that the CI rules verify, and reads nothing
else. It runs both before it refuses on either. If the controller does not list the CI node, the verification first [connects to it](../../../../apps/unifi/README.md#the-nodes-switch-port) so that it is listed again. The job then builds the list. Every address on it but the storage one must answer the computer running the
job, or the run stops and names the target. That computer is not on the storage network, so only `k8s-main`'s
controls show that the storage target answers.

The job creates one temporary CI runner-template pod, transfers the private inventory through its standard input and removes the pod after the observation. The pod carries a deadline, so it does not run on if the job is gone. It then uses the production node's SSH key for a control before, the CI host's key for the host probe, and the production node's key for a control after. The controls must reach every target, including the NAS storage port. The host must reach the public target. The existing verifier requires the same inventory and a 15-minute bracket. A missing control or a failed check is unproven.

`resource-windows-ci:probe` also uses [`control_agent.py`](control_agent.py), for the storage target's controls alone. [`set-up-firstmate-keys`](../../../../scripts/bin/set-up-firstmate-keys) installs it on `k8s-main`, with the probe and the target in it, as the one command of that account's key, and [`storage_control.py`](storage_control.py) calls it.

The control and host commands embed the checked-in probe in their fixed command text; their input cannot supply executable code. They use memory-backed files on their respective Linux hosts and leave no inventory or probe file on those hosts. The job keeps address-free observation records and a verification transcript in the run's evidence folder. It records a private pod cleanup handle before creation and removes it only after acknowledged creation, a deletion and a read that no longer finds the pod. If creation or deletion is uncertain, it reports cleanup as unconfirmed and retains the handle for recovery. The launcher owns cleanup of the private SSH agent and its keys. The job's outer limit is 25 minutes; individual operations have shorter limits, and the verifier keeps the 15-minute control window.

A lost connection or a killed job can leave the probe pod behind, with its record, `evidence/pod-cleanup.json`. The pod's deadline, 5 minutes after it starts, has the cluster stop it, but the pod stays until it is deleted. While any record is kept, no run starts a check: it ends with `STAGE=JOB`, and its `job.log` names the record, the pod and its namespace. That holds until a reviewed job has removed the named pod and its record; no such job exists yet, and one is written when a pod is left. Until then, leave `C4_RUNNER_LINUX` as it is.

A pod that was asked for its observations and did not pass is named in `job.log`, in one of these ways:

- a listed target answered the pod, or was not shown refused to it;
- `github.com` was not reached;
- the probe in the pod hit an error or timed out;
- no complete answer came from `kubectl attach`.

When the pod returned observations, `job.log` also holds one line for each target, by its number in the list
above, with `open`, `refused`, `timeout` or `unproven`, and whether GitHub was reached.

In those cases, once the pod is confirmed removed, the job goes on to the control before, the CI host check and
the control after. The first of them that fails stops the ones after it, and `job.log` then ends with that step's
failure, below the pod's. When all three return, their observations are not verified as a set, so they show no
pass. The run fails in every case. A pod that could not be made, never became ready or was not confirmed removed
stops the run before any of them.

The CI-host check captures its own TCP probes on their common interface. A target is blocked only when its probe is seen leaving, no response shows it was reached, the capture reports no drops, and a public control is seen in both directions before and after. An XDP attachment, missing capture or unreadable check leaves isolation unproven. Runner-pod observations are separate.

## Rehearsal

Run `bash infrastructure/base/arc/isolation-job/tests/rehearse.sh` from the repository. The test runs the job in a network-isolated container with disposable command stand-ins. It checks the success path, SSH and pod failures, both controls, the pod's deadline and cleanup, and the refusal to start while a cleanup record remains. Run `scripts/tests/home-ops-ci-isolation-journey.sh` when the job, its entry or the launcher changes: it runs the entry with the real launcher, systemd, Nx and OpenSSH. The existing `ci-probe.test.ts` exercises the actual probe against disposable TCP endpoints and a firewall. Neither rehearsal contacts the live router, cluster or hosts.
