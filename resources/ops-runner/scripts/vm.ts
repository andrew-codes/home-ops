/**
 * The one switch for the deployment. It stays false until a released Infinitary
 * app can sign the runner's approvals and production use has been approved.
 * Turning it on is a reviewed change. While false, `provision` and
 * `deploy` stop before they read anything.
 */
const runnerEnabled: boolean = false

/** The Proxmox node, which only its administrator can log in to. */
const nodeName = "pve-next"
const vmName = "ops-runner"
/** VM ids are unique in the cluster: 30200 and 30201 are the CI machine and its template. */
const vmId = "30300"
const diskStorage = "local-lvm"
const apiUsername = "root@pam"
const cores = 2
const memoryMiB = 2048
const diskGiB = 20

/** The computers that may ask the runner for a job. Each has its own SSH key. */
const requesterIds = [
  "andrew-mbp",
  "firstmate",
  "windows-dev",
  "mac-mini",
] as const

const assertEnabled = () => {
  if (!runnerEnabled) {
    throw new Error(
      "The ops runner is disabled (runnerEnabled in resources/ops-runner/scripts/vm.ts). Nothing was read or changed.",
    )
  }
}

export {
  apiUsername,
  assertEnabled,
  cores,
  diskGiB,
  diskStorage,
  memoryMiB,
  nodeName,
  requesterIds,
  runnerEnabled,
  vmId,
  vmName,
}
