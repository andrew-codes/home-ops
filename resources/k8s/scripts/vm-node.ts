import { withHostKeyPin } from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"
import { execFile } from "node:child_process"

type ClusterVm = { type: string; vmid: number; node: string }

/**
 * The node Proxmox says runs the VM, read from the cluster through the pve-next host. The
 * provider keeps the node the VM was created on in Terraform's state ID, so the state cannot
 * say where the VM runs after a move. Resolves to undefined when no guest has the ID, so a
 * rebuild can create the VM on the target node. Rejects when a container holds the ID, or
 * when more than one VM does.
 */
const runningNode = (
  host: MachineHost,
  vmId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> =>
  withHostKeyPin([host], ({ ownConnectionArgs }) =>
    readRunningNode(host.address, ownConnectionArgs, vmId, env),
  )

const readRunningNode = (
  address: string,
  sshArgs: string[],
  vmId: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> =>
  new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        ...sshArgs,
        "-o",
        "BatchMode=yes",
        `root@${address}`,
        "pvesh get /cluster/resources --type vm --output-format json",
      ],
      { env },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `Could not read where the VM runs from ${address}: ${error.message}. Nothing was changed.`,
            ),
          )
          return
        }
        // Guest IDs are unique across VMs and containers, so a container with this ID is a
        // refusal, not a missing VM.
        const guests = (JSON.parse(stdout) as ClusterVm[]).filter(
          (item) => String(item.vmid) === vmId,
        )
        if (guests.length === 0) {
          resolve(undefined)
          return
        }
        const vms = guests.filter((item) => item.type === "qemu")
        if (vms.length !== 1 || guests.length !== 1) {
          reject(
            new Error(
              `Expected one VM with ID ${vmId} in the cluster, found ${vms.length}${guests.length > vms.length ? ` (and ${guests.length - vms.length} other guest with that ID)` : ""}. Nothing was changed.`,
            ),
          )
          return
        }
        resolve(vms[0].node)
      },
    )
  })

export { runningNode }
