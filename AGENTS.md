Cloud ID: cca19622-1a7b-4310-bcfb-3f1d51db0dfd

# Documentation

Documentation lives in the Confluence space `HA` ("Home Ops"), published at
https://smithsimms.atlassian.net/wiki/spaces/HA/overview
(canonical: https://smithsimms.atlassian.net/wiki/spaces/HA).

The space is not public: readers are invited one at a time, and some are outside the family.

Write every page, comment, attachment and title as if it were public. Never put in a password, token, key,
sign-in code, internal address, domain, NAS path, home address, private detail of a person, or a protection
that is off and how to get past one. Say where it is kept instead. A bare machine name may stay. A private
detail that is still needed goes in the private space, never in `HA`.

Run the docs check on the whole text before every publish; when it fails, do not publish:
[`scripts/bin/docs-check.py`](scripts/bin/docs-check.py) `--help` says how to check a page, new text or a file
you are about to attach, and how to accept a file after you have opened it. A picture from outside Confluence
never passes: attach a copy. An older version keeps what a later edit removes, so report a mistake, do not only
edit it.

- Search that space for relevant documentation before starting work.
- When you add, change, or remove a feature, service, or operational procedure, update the
  affected pages in space `HA` in the same unit of work. Documentation is not optional follow-up.
- Read and write those pages with the `twg` CLI (`twg confluence search`, `twg confluence tree`,
  `twg confluence content get|create|update`); see the `twg-confluence` skill. Never use an
  Atlassian MCP server for this.

## Before any write to a page

Before any write to a Confluence page, in any space, compare the live page's id, title and space key with the approved
destination: what the approval names, or the task when a write needs no approval. An id or a title does not show which
space a page is in, and an older version keeps what was written to the wrong one. Compare twice, every time, with the
same approved values, never values from a new read or search:

```sh
page='<id>' space='<SPACE KEY>' title='<title>'
python3 scripts/bin/docs-check.py "$page" --destination "$space" "$title"                                      # 1
python3 scripts/bin/docs-check.py "$page" --destination "$space" "$title" && twg confluence content ... "$page" # 2
```

1. Run the first before you prepare the write or ask for its approval. Put the page id, title, space key and version it
   prints in the request, and nothing else of the page.
2. Send the write chained to the second, so that a refusal stops it. For a write to `HA`, give this check exactly the
   title, body, comment or file that the write sends: it does not read an old title or body it is told is replaced.

- The write names the same `"$page"`, as a number and without `--site` or `--profile`, so that it reaches the page and
  site that were compared.
- For a comment or an attachment, `page` is the page it is on. A command that takes only a comment or attachment id
  names no page: take that id from a list of `"$page"` read after the first check.
- For a new page, `page` is its parent, and its own text gets a docs check without a page. At the top of a space it has
  no parent: give the create command the approved space key. For a move, chain a check of the page and one of the
  parent or sibling it goes to.
- When a check refuses or cannot read the page, do not write and do not change the values until they match: report it.

# This repository is public

Files, commit messages, branch and tag names and pull request text are read by anyone. Never put in the street, home address, names of the area or shops near it, a phone number, a personal email or the home's internet address. Home network addresses that the files already hold may stay. A new machine's address goes in 1Password, never here; made-up addresses in tests and examples use the documentation ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), and made-up phone numbers 555-0100 to 555-0199.

A README may name a switch and what it is for. It never says that a protection is off or unproven on the live system, gives a recipe that works without administrator rights, gives a direct way in, or says how an account is recovered. It claims a protection only when the code here makes it hold.

[`scripts/bin/push-check.py`](scripts/bin/push-check.py) refuses a push that holds a private word; its `--help` says what it reads and what may stay.

- `yarn install` installs it as the clone's pre-push hook, which runs the check as the fetched `origin/main` has it. In a clone without it, run `git fetch origin main`, then `node scripts/bin/install-push-check.mjs`; it fails, and says so, when it installs nothing, except with `CI` set, where it skips silently.
- It reads the docs check's private word list, so `twg` must be signed in. When the list cannot be read, the push is refused.
- Push with `git push` from a shell, which runs the hook. Never pass `--no-verify`.
- Before you open or edit a pull request, check its title, body and squash message: `python3 scripts/bin/push-check.py --pr-title "<title>" --pr-body-file <body> --pr-body-file <squash message>`.
- For a false positive, add an `allow: <text>` line to the private word list.

# Issues

Found in Jira `HO` project.

# Running Nx targets

When Nx detects an AI agent, it prints only a summary after the whole run ends, with no task output and no sign that a task started.
A long target therefore looks stuck before it starts. Pass `--output-style=stream` to see each task's output as it runs.

# Tests that use Docker, servers or temporary folders

A new Python or shell test begins a test run before it starts a server, builds an image or makes a container, network, volume or temporary folder, so that the next run removes what a killed one leaves.
Each server's command line names a path in the run's temporary folder, or nothing finds it.
The header of [packages/test-leftovers/leftovers.py](packages/test-leftovers/leftovers.py) says how. Jest does it for every project that uses `@ha/configure-jest`.

On a shared computer, stop or remove only the processes, containers, networks and folders your own run started, by the id it recorded. Never match command text, image or name (`pkill -f`, removing containers by image), and never quit or restart Docker Desktop while others may use it.

# Tests that need Ansible

Mark a test that runs `ansible-playbook` with `needs_ansible` (Python) or `needsAnsible` (Jest) from [packages/ansible/testing](packages/ansible/testing), and source `needs-ansible.sh` from there first in a shell test. Never skip it by hand: where the program is missing, the test must fail and name it. Leave a test that does not need Ansible unmarked.
`HOME_OPS_TESTS_WITHOUT_ANSIBLE=1` skips these tests instead. Set it only on native Windows, where Ansible cannot run, or when the user asks. Anywhere else, report that `ansible-playbook` is missing: a run with the switch does not pass a gate.

# Troubleshooting with gcx

`gcx` (Grafana CLI) is installed and already logged in to the production Grafana with a read-only token.
Use it to troubleshoot: query logs (VictoriaLogs), metrics (VictoriaMetrics) and alert state.
Never ask for, print or handle the token. gcx keeps it in the OS keychain. On firstmate-vm the deploy keeps it in the Default keyring beside the kubectl token, and `~/.local/bin/gcx` hands it to gcx; when that keyring is locked, gcx fails at once and says why (resources/firstmate-vm/README.md, "Cluster access and Grafana"). Still run gcx under `timeout 20`: elsewhere a locked keychain makes it wait for an unlock prompt with no deadline.

```sh
timeout 20 gcx datasources list                             # datasource UIDs; the victoriametrics UID is generated, so look it up
timeout 20 gcx metrics query 'up == 0' --since 1h           # PromQL; default datasource is VictoriaMetrics
timeout 20 gcx metrics query 'ALERTS{alertstate="firing"}'  # alerts the main vmalert has firing now; StorageLinkDown is not here (see below)
# vmalert's rules are data source-managed: `gcx alert rules list` and `gcx alert groups list` return only
# Grafana-managed rules, which this cluster does not use, so they return no rows here. For each vmalert rule's
# state, health and lastError, substitute the victoriametrics UID from `gcx datasources list` for
# <victoriametrics-uid> and keep the quotes. Filter with --jq: gcx writes a large response to /tmp and prints only a reference.
# That list covers the main vmalert only. StorageLinkDown runs in a second vmalert on its own store, so it is in
# neither this list nor the ALERTS series above; see "Storage link" in deployments/base/alerting/README.md, and
# look for it in Grafana's Alertmanager alert groups.
timeout 20 gcx api "/api/prometheus/<victoriametrics-uid>/api/v1/rules" --jq '.data.groups[].rules[] | {name,state,health,lastError}'
# Logs: gcx logs query is Loki-only, so call VictoriaLogs (LogsQL) through Grafana's datasource proxy.
# Substitute the victorialogs UID from `gcx datasources list` for <victorialogs-uid> and keep the quotes.
timeout 20 gcx api "/api/datasources/proxy/uid/<victorialogs-uid>/select/logsql/query" \
  -d 'query=kubernetes.pod_namespace:="default" error&start=30m&limit=20' \
  -H 'Content-Type: application/x-www-form-urlencoded' -o json
```

# Commands that reach live systems, and kubectl

No crew command runs on Andrew's MacBook Pro. A crew command that reaches a live machine, a cluster or 1Password runs only on firstmate (the Linux guest `resources/firstmate-vm` builds), as a job on the reviewed list, through `scripts/bin/with-home-ops-secrets`; [scripts/bin/home-ops-jobs.md](scripts/bin/home-ops-jobs.md) says how, which jobs run on firstmate and what never does. It needs Andrew's `Allow for this task` on a request from a task on firstmate that names the job, never `Always allowed`. Grafana reads with `gcx` need no job, and the isolated home-ops runner stays off. Local tests and builds that touch no real system run where the task runs.

A crew does not run `kubectl` against the cluster. The `cluster:status` job reads pods, warning events and Flux state, and `k8s-main:node-ready` whether that node is Ready; other state comes from `gcx` as above. For a cluster read that none of these gives, stop and report it (resources/firstmate-vm/README.md, "Cluster access and Grafana").
`~/.kube/config` on firstmate-vm is read-only on purpose: never chmod, edit or replace it. Never read the keyring item that holds the cluster token, and do not look for another credential.

On every computer, give a throwaway cluster (kind, k3d, minikube) its own kubeconfig and pass it to every command until the cluster is deleted: `kind create cluster --kubeconfig <temp file>`, `kubectl --kubeconfig <temp file>` and `kind delete cluster --kubeconfig <temp file>`, or export `KUBECONFIG=<temp file>` in a subshell that runs them all. Without one, kind makes its context current in `~/.kube/config`, and `kind delete cluster` leaves that file with no current context.

When a test replaces kubectl with a stand-in, run it with `KUBECONFIG` set to an empty file, the stand-in called by its full path (a script that calls kubectl through a `KUBECTL` variable takes the stand-in's path from it), and no network, for example in a container started with `--network none` (`unshare -rn` also works on Linux). Without the network block, a test that misses its stand-in falls back to kubectl's default local server, so the block is required. A script written for the captain's terminal is never run by the crew outside that setup.

The rest of this section is only for a session Andrew runs himself on his MacBook Pro, never a crew: there `kubectl` reads the cluster through 1Password with a prompt.

You have read-only Kubernetes access: no Secrets, no writes, no exec.
The kubeconfig exists only in 1Password at `op://home-ops/k8s-firstmate-readonly/kubeconfig`.
Pass it per command through process substitution, so the value goes straight from `op` to `kubectl`:

```sh
kubectl --kubeconfig <(op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig') get pods -n <namespace>
```

Rules:

- Never see the kubeconfig value. The only allowed use of `op read` is inside `--kubeconfig <(...)` as above.
- Never print, echo, cat, redact, or inspect it or any of its fields, and never run `op read` to stdout.
- Never write the kubeconfig or its token to a file, env var, log, commit or chat.
- Never use another kubeconfig or ask for admin access.
- Never run commands that change the cluster.

In the examples below, `KC` stands for `--kubeconfig <(op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig')`. Write it out in full in every command.

```sh
kubectl KC get pods -n <namespace>                            # pods in a namespace
kubectl KC describe pod <pod> -n <namespace>                  # state, restarts, events
kubectl KC logs <pod> -n <namespace> --since=1h --tail=100    # add -p for the previous container
kubectl KC get events -A --field-selector type=Warning        # cluster-wide warnings
kubectl KC get kustomizations.kustomize.toolkit.fluxcd.io -A  # Flux Kustomization status
kubectl KC get helmreleases.helm.toolkit.fluxcd.io -A         # HelmRelease status
```

# Writing Content for AI Consumption

When creating or editing content intended to be consumed by AI agents (e.g., AGENTS.md files, prompt instructions, agent configuration), follow the guidelines in [.agents/writing-for-ai.md](.agents/writing-for-ai.md).

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
