import { execFile } from "node:child_process"

type ClusterVm = { type: string; vmid: number; node: string }

/**
 * The node Proxmox says runs the VM, read from the cluster through the pve-next host. The
 * provider keeps the node the VM was created on in Terraform's state ID, so the state cannot
 * say where the VM runs after a move. Rejects unless exactly one VM has the ID.
 */
const runningNode = (
  host: string,
  vmId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        `root@${host}`,
        "pvesh get /cluster/resources --type vm --output-format json",
      ],
      { env },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `Could not read where the VM runs from ${host}: ${error.message}. Nothing was changed.`,
            ),
          )
          return
        }
        const matches = (JSON.parse(stdout) as ClusterVm[]).filter(
          (item) => item.type === "qemu" && String(item.vmid) === vmId,
        )
        if (matches.length !== 1) {
          reject(
            new Error(
              `Expected one VM with ID ${vmId} in the cluster, found ${matches.length}. Nothing was changed.`,
            ),
          )
          return
        }
        resolve(matches[0].node)
      },
    )
  })

export { runningNode }
