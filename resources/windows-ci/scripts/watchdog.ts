import { logger } from "@ha/logger"
import { jobLogin, withHostKeyPin } from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { note } from "./note"
import { vmId } from "./vm"

// A reboot during setup is back within this, so only a VM that stays down is cancelled.
const unhealthyLimitMs = 240_000
// The node answers every 15 s, after at most 10 s for the guest agent.
const silentLimitMs = 60_000

// Ends by itself at the time the phone's deploy job may take, so a lost session leaves nothing on the node for good.
const nodeLoop = `sudo -n timeout 10800 sh -c 'while :; do if qm status ${vmId} | grep -q "status: running" && timeout 10 qm guest cmd ${vmId} ping >/dev/null 2>&1; then echo ok; else echo down; fi; sleep 15; done'`

/** Judges what the node says about the VM. Each call answers why to cancel, or undefined. */
const createJudge = (startedAt: number) => {
  let heard = startedAt
  let downSince: number | undefined
  const check = (at: number): string | undefined => {
    if (downSince !== undefined && at - downSince >= unhealthyLimitMs) {
      return "the VM or its guest agent stayed down for 4 minutes"
    }
    if (at - heard >= silentLimitMs) return "the node stopped answering"
    return undefined
  }
  const line = (text: string, at: number): string | undefined => {
    // Both limits before this answer counts: a late one does not undo a limit that has run out.
    const expired = check(at)
    if (expired) return expired
    if (text !== "ok" && text !== "down") {
      return "the node answered neither ok nor down"
    }
    heard = at
    downSince = text === "ok" ? undefined : (downSince ?? at)
    return check(at)
  }
  return { check, line }
}

const sshArguments = (address: string, pinned: string[]): string[] => [
  ...pinned,
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
  ...(jobLogin()
    ? [
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        `IdentityFile="${process.env.HOME_OPS_IDENTITY}"`,
      ]
    : []),
  `andrew@${address}`,
  nodeLoop,
]

const watched = async <T>(
  sshSession: string[],
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController()
  const judge = createJudge(performance.now())
  const session = spawn("ssh", sshSession, {
    env: process.env,
    stdio: ["ignore", "pipe", "inherit"],
  })
  let watching = true
  let answered = () => {}
  const first = new Promise<void>((resolve) => {
    answered = resolve
  })
  const cancel = (reason: string | undefined) => {
    if (!reason || !watching || controller.signal.aborted) return
    controller.abort(new Error(`The watchdog cancelled the setup: ${reason}.`))
    answered()
    // After the abort, so that a note that cannot be written leaves nothing running.
    try {
      note(`The watchdog cancelled the setup: ${reason}`)
    } catch (error) {
      logger.info(`The watchdog's note was not written: ${error}`)
    }
  }
  createInterface({ input: session.stdout! }).on("line", (text) => {
    cancel(judge.line(text, performance.now()))
    answered()
  })
  session.on("error", () => cancel("the node watch could not start"))
  session.on("close", () => cancel("the session with the node ended"))
  const timer = setInterval(() => cancel(judge.check(performance.now())), 1000)
  try {
    await first
    controller.signal.throwIfAborted()
    return await run(controller.signal)
  } finally {
    watching = false
    clearInterval(timer)
    session.kill()
  }
}

/**
 * Runs `run` while a session on the node watches the VM and its guest agent. `signal` aborts when the
 * VM stays down, or the watch itself is lost, since a play that waits on a VM it cannot reach ends only
 * at its own long limits. `run` starts once the node has answered.
 */
const withWatchdog = <T>(
  nodeHost: MachineHost,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> =>
  // No question first: the session is the only connection here, and it checks the key itself.
  withHostKeyPin(
    [nodeHost],
    ({ ownConnectionArgs }) =>
      watched(sshArguments(nodeHost.address, ownConnectionArgs), run),
    { skip: true },
  )

export { createJudge, withWatchdog }
