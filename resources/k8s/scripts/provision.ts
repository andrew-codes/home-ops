import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import fs from "fs/promises"
import path from "path"
import deploy from "./deploy"
import { nodeHostname } from "./node"
import { STATE_LABEL, statePath } from "./state"
import { provisionDir, vmSettings } from "./vm"

/**
 * Terraform state from the time k8s-main was an LXC container would make the
 * apply destroy CT 20144. The container itself is gone since 2026-12-15, but its
 * backups restore under the same ID. Refuse to run against that state;
 * `nx run resource-k8s:clean/provision` removes it.
 */
const assertNoLxcState = async (): Promise<void> => {
  const state = await fs
    .readFile(statePath(provisionDir), "utf8")
    .catch(() => "")
  if (state.includes('"proxmox_lxc"')) {
    throw new Error(
      `${STATE_LABEL} still tracks an LXC container. Run \`nx run resource-k8s:clean/provision\` first so Terraform does not destroy it.`,
    )
  }
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options?: Record<string, string>,
): Promise<void> => {
  await assertNoLxcState()

  const { ip, pveNextHost, sshPublicKeys, sourceTemplateId, terraformVars } =
    await vmSettings(configurationApi)

  // Puts the cloud-init user-data snippet and the Ubuntu cloud-image template
  // on pve-next, so the clone below has something to boot from.
  await runPlaybook(
    path.join(provisionDir, "pve-prepare.yml"),
    [pveNextHost],
    {
      hostname: nodeHostname,
      template_id: sourceTemplateId,
    },
    undefined,
    // A private vars file, so a comment holding a quote cannot break the command line.
    { ssh_public_keys: ansibleKeyList(sshPublicKeys) },
  )

  await terraform.apply(
    terraformVars,
    provisionDir,
    path.join(__dirname, "..", ".terraform"),
  )

  await runPlaybook(path.join(provisionDir, "provision.yml"), [ip], {})

  await deploy(configurationApi, context, options)
}

export default run
