import { execFile } from "node:child_process"

import type { Remote } from "./reach"

const SSH_TARGET = /^[a-z_][a-z0-9_-]{0,31}@[A-Za-z0-9.-]+$/

/**
 * SSH to the Mac as the account the captain names in RUNNER_MAC_SSH
 * (user@address). The command is passed as one argument, never through a
 * local shell, and BatchMode keeps it from stopping at a password prompt.
 */
const sshRemote = (target: string): Remote => {
  if (!SSH_TARGET.test(target)) {
    throw new Error("RUNNER_MAC_SSH must look like user@192.168.40.100.")
  }
  return (command) =>
    new Promise((resolve) => {
      execFile(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", target, command],
        { timeout: 60_000 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : error
                ? 255
                : 0
          resolve({ code, output: `${stdout}${stderr}` })
        },
      )
    })
}

/** host:port pairs from RUNNER_PROBE_EXTRA, for private addresses that have no configuration entry. */
const parseExtraTargets = (
  value: string | undefined,
): Array<{ label: string; host: string; port: number }> =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const [host, port] = entry.split(":")
      if (
        !host ||
        !/^[A-Za-z0-9.-]+$/.test(host) ||
        !Number.isInteger(Number(port))
      ) {
        throw new Error(
          `RUNNER_PROBE_EXTRA entry "${entry}" must be host:port.`,
        )
      }
      return { label: `${host}:${port}`, host, port: Number(port) }
    })

export { parseExtraTargets, sshRemote }
