import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"
import { jobHostKeyVars } from "./job-login"

/** The NAS on the storage network (src/deployment/vars/storage-network.yml). */
const STORAGE_NAS_ADDRESS = "192.168.20.1"

/**
 * Read-only check of the iSCSI initiator on the running node: iscsiadm and
 * iscsid present and running, iscsi_tcp loaded, the initiator name, the
 * replacement and command timeouts (saved, live sessions and attached disks),
 * and TrueNAS (truenas/ip) reachable on TCP 3260 and 443 from the node.
 *
 * After the portal cutover, run it with TRUENAS_ISCSI_PATH=storage: TCP 3260 is then checked
 * on the storage address and every live session must connect to it. That path needs the
 * storage cable, so it refuses to run without STORAGE_LINKS_CABLED=confirmed.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "k8s/ip")
  const truenasIp = await requireConfig(configurationApi, "truenas/ip")
  const onStorage = process.env.TRUENAS_ISCSI_PATH === "storage"
  if (onStorage && process.env.STORAGE_LINKS_CABLED !== "confirmed") {
    throw new Error(
      `TRUENAS_ISCSI_PATH=storage checks ${STORAGE_NAS_ADDRESS}, which needs the storage cables. Plug them in and set STORAGE_LINKS_CABLED=confirmed, or leave TRUENAS_ISCSI_PATH unset.`,
    )
  }

  await runPlaybook(
    path.join(
      __dirname,
      "..",
      "src",
      "deployment",
      "playbooks",
      "verify-iscsi.yml",
    ),
    [ip],
    {
      truenasIp,
      ...(onStorage && { truenasIscsiIp: STORAGE_NAS_ADDRESS }),
      ...jobHostKeyVars(ip),
    },
  )
}

export default run
