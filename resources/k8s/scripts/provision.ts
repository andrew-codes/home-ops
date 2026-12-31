import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import {
  ansibleKeyList,
  checkHostKeys,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
import path from "path"
import deploy from "./deploy"
import { nodeHostname } from "./node"
import { runningNode } from "./vm-node"
import { holdsVm } from "./state"
import { cpuTypeChanges } from "./plan-check"
import { provisionDir, vmGuestId, vmSettings } from "./vm"

const dataDir = path.join(__dirname, "..", ".terraform")

/**
 * Terraform state from the time k8s-main was an LXC container would make the
 * apply destroy CT 20144. The container itself is gone since 2026-12-15, but its
 * backups restore under the same ID. Refuse to run against that state. It is read
 * through Terraform, from the shared state bucket.
 */
const readState = async (): Promise<string> => {
  const state = await terraform.statePull(provisionDir, dataDir)
  if (state.includes('"proxmox_lxc"')) {
    throw new Error(
      "The k8s Terraform state still tracks an LXC container. Nothing was changed. Do not apply it: Terraform would destroy the container. Ask who wrote it to the k8s key of the state bucket.",
    )
  }
  return state
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options?: Record<string, string>,
): Promise<void> => {
  const state = await readState()

  const {
    ip,
    pveNextHost,
    vmNodeHost,
    sshPublicKeys,
    sourceTemplateId,
    terraformVars,
  } = await vmSettings(configurationApi)
  const guestId = vmGuestId(terraformVars)
  await checkHostKeys([pveNextHost, vmNodeHost])

  // Terraform would plan to move the running VM to its target node, and the provider does that as a
  // live migration. Refuse until move-node has moved the VM there, so the apply never does it. With
  // no guest holding the ID, the plan creates the VM on the target node instead.
  const runningOn = await runningNode(pveNextHost, terraformVars.vmId)
  if (runningOn !== undefined && runningOn !== terraformVars.targetNode) {
    throw new Error(
      `k8s-main runs on ${runningOn}, and provision targets ${terraformVars.targetNode}. Run move-node first; provision would otherwise live-migrate the running VM. Nothing was changed.`,
    )
  }

  // The VM's CPU type changes only in move-node's restart mode, which the captain times. A plan
  // that changes it would leave the change pending on the running VM, so refuse before anything
  // is written.
  const plan = await terraform.plan(terraformVars, provisionDir, dataDir)
  if (cpuTypeChanges(plan)) {
    throw new Error(
      "k8s-main's CPU type differs from provision.tf, so the plan would change the running VM. Run move-node restart first, at a time you choose. Nothing was changed.",
    )
  }

  // Puts the cloud-init user-data snippet and the Ubuntu cloud-image template
  // on the VM's node, so the clone below has something to boot from.
  await runPlaybook(
    path.join(provisionDir, "pve-prepare.yml"),
    [vmNodeHost],
    {
      hostname: nodeHostname,
      template_id: sourceTemplateId,
      // The play stops before writing when the guest exists and the state does not hold it.
      vm_id: terraformVars.vmId,
      vm_in_state: holdsVm(state, guestId),
    },
    undefined,
    // Secret variables stay off the command line, so a comment holding a quote cannot break it.
    { ssh_public_keys: ansibleKeyList(sshPublicKeys) },
  )

  await terraform.applyPlan(plan, terraformVars, provisionDir, dataDir)

  await runPlaybook(
    path.join(provisionDir, "provision.yml"),
    // The play runs on this computer and only waits until the VM's SSH port answers.
    { playChecks: [ip] },
    {},
  )
  await saveRebuiltHostKey("k8s-main", vmNodeHost)

  await deploy(configurationApi, context, options)
}

export default run
