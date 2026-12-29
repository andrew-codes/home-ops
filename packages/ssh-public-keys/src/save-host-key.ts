import { spawn } from "node:child_process"
import { join } from "node:path"
import type { MachineHost, MachineName } from "./host-keys"

const command = join(
  __dirname,
  "..",
  "..",
  "..",
  "scripts",
  "bin",
  "save-host-key",
)

/**
 * Saves the host key of a machine that this run has just made or rebuilt, so that the deploy after
 * it signs in. The command reads the key through `holder`, the Proxmox node or the NAS this run
 * checked and made the machine on, and through no other host, since another node can hold another
 * guest under the same number. It never reads it from what answers at the machine's address, and
 * changes nothing when that key is already saved. It waits up to `waitSeconds` for a machine that
 * is still starting.
 *
 * It needs the person's own 1Password session, so a reviewed job cannot run it.
 */
const saveRebuiltHostKey = (
  machine: MachineName,
  holder: MachineHost,
  waitSeconds = 300,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const through = [machine, "--through", holder.machine]
    const child = spawn(command, [...through, "--wait", String(waitSeconds)], {
      stdio: "inherit",
    })
    child.on("error", reject)
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `The new host key of ${machine} is not saved (see above), so nothing signs in to it yet. When that is fixed, run: scripts/bin/save-host-key ${through.join(" ")}`,
            ),
          ),
    )
  })

export { saveRebuiltHostKey }
