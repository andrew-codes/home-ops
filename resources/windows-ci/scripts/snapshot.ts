import { ensureCollection, runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { firstmateKeyLine } from "@ha/ssh-public-keys"
import path from "path"
import { withGuestSession } from "./guest-session"
import { note } from "./note"
import { deploymentDir } from "./paths"
import { whileResetIsHeld } from "./reset"
import { loadNode } from "./settings"
import {
  adminUsername,
  cleanSnapshotName,
  network,
  snapshotPrefix,
  vmId,
} from "./vm"
import { withWatchdog } from "./watchdog"

/** How Ansible reaches Windows. The host key settings are in src/ssh.yml. */
const guestConnection = {
  ansible_user: adminUsername,
  ansible_connection: "ssh",
  ansible_shell_type: "powershell",
}

/**
 * Sets Windows up and saves it as the clean snapshot the node rolls back to:
 *
 *  1. start.yml starts the VM; with `fromClean` it first rolls back to the newest
 *     clean snapshot, and without it refuses when one exists.
 *  2. deploy.yml installs everything, stops unless Windows is activated, and shuts
 *     Windows down, over one shared connection (guest-session.ts). With `watchdog`,
 *     the node cancels it when the VM stays down (watchdog.ts).
 *  3. snapshot.yml snapshots the stopped VM, then removes the older clean ones.
 *
 * The node's reset service, once installed, is held for all of it: it rolls the VM back
 * on its own, which must never happen during these steps.
 *
 * A step that fails throws, so no snapshot is saved and the older one stays.
 */
const saveCleanSnapshot = async (
  configurationApi: ConfigurationApi<Configuration>,
  { fromClean, watchdog }: { fromClean: boolean; watchdog?: boolean },
): Promise<string> => {
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  // Read before the VM is touched: a failed read must not save a snapshot without the key.
  const firstmate = await firstmateKeyLine(
    configurationApi.get as (name: string) => Promise<string>,
    "windows-ci",
  )
  // The guest plays use it, so its absence shows before the VM is touched.
  ensureCollection("ansible.windows")
  const nodeVars = {
    pve_node: nodeName,
    vm_id: vmId,
    snapshot_prefix: snapshotPrefix,
  }

  return whileResetIsHeld(nodeHost, async () => {
    await runPlaybook(path.join(deploymentDir, "start.yml"), [nodeHost], {
      ...nodeVars,
      from_clean: fromClean,
      guest_ip: network.address,
      // A check of the port is a new connection, and deploy.yml waits by itself.
      wait_for_ssh: false,
    })
    note("The VM is started")
    const setUp = (signal?: AbortSignal) =>
      withGuestSession((session) =>
        runPlaybook(
          path.join(deploymentDir, "deploy.yml"),
          [network.address],
          {
            ...guestConnection,
            ...session,
            update_windows: fromClean,
            firstmate_key_line: firstmate ?? "",
          },
          undefined,
          undefined,
          { signal },
        ),
      )
    await (watchdog ? withWatchdog(nodeHost, setUp) : setUp())
    note("Windows is set up and shut down")
    const snapshot = cleanSnapshotName(new Date())
    await runPlaybook(path.join(deploymentDir, "snapshot.yml"), [nodeHost], {
      ...nodeVars,
      snapshot_name: snapshot,
    })
    note(`Saved the snapshot ${snapshot}`)
    return snapshot
  })
}

export { guestConnection, saveCleanSnapshot }
