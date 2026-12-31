import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createJudge, withWatchdog } from "../watchdog"

// HOO-1144: "a stop and cancel path for the node watchdog".

jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

type Event = { text: "ok" | "down" | "?" | "tick"; after: number }
type Timed = Event & { at: number }

// Rule, over the times alone: the watch cancels at the first moment that is 60 s or more after the
// last answer, or 4 minutes or more after a down answer that no ok has followed, even when an answer
// comes at that very moment, or at an answer that is neither ok nor down; else never. A tick is a
// moment with no answer.
const cancelsAt = (events: Timed[], index: number): boolean => {
  const now = events[index]
  const before = events.slice(0, index)
  const lastAnswer = before.filter((event) => event.text !== "tick").at(-1)
  const lastOk = before.map((event) => event.text).lastIndexOf("ok")
  return (
    now.at - (lastAnswer?.at ?? 0) >= 60_000 ||
    before
      .slice(lastOk + 1)
      .some((event) => event.text === "down" && now.at - event.at >= 240_000) ||
    now.text === "?"
  )
}

/** The judge's answer to each event, at its time. */
const judged = (events: Timed[]) => {
  const judge = createJudge(0)
  return events.map(({ text, at }) =>
    text === "tick" ? judge.check(at) : judge.line(text, at),
  )
}

it("cancels exactly when the VM stayed down for 4 minutes or the node stopped answering", () => {
  const kinds: Event[] = [
    { text: "ok", after: 50_000 },
    // Five of these are 4 minutes to the millisecond.
    { text: "down", after: 48_000 },
    { text: "down", after: 59_999 },
    { text: "ok", after: 60_000 },
    { text: "?", after: 50_000 },
    { text: "tick", after: 30_000 },
  ]
  const wrong: string[] = []
  // Every order of up to 8 of these.
  const walk = (events: Timed[]) => {
    const expected = events.findIndex((_, index) => cancelsAt(events, index))
    const stopped = judged(events).findIndex((reason) => reason !== undefined)
    if (stopped !== expected) wrong.push(JSON.stringify(events))
    if (events.length < 8 && expected === -1) {
      const at = events.at(-1)?.at ?? 0
      kinds.forEach((kind) =>
        walk([...events, { ...kind, at: at + kind.after }]),
      )
    }
  }
  walk([])

  expect(wrong.slice(0, 3)).toEqual([])
})

const down = "the VM or its guest agent stayed down for 4 minutes"
/** A VM down from 10 s, answered every 50 s until 210 s. */
const outage: Timed[] = [10, 60, 110, 160, 210].map((seconds) => ({
  text: "down",
  after: 0,
  at: seconds * 1000,
}))
const then = (...rest: [Event["text"], number][]): Timed[] => [
  ...outage,
  ...rest.map(([text, at]) => ({ text, after: 0, at })),
]

it.each([
  ["at 4 minutes, with no answer yet", then(["tick", 250_000]), [5, down]],
  ["at an ok that comes at 4 minutes", then(["ok", 250_000]), [5, down]],
  [
    "not after an ok in time, until another 4 minutes of down",
    then(
      ["ok", 249_999],
      ["tick", 250_000],
      ["down", 290_000],
      ["down", 340_000],
      ["down", 390_000],
      ["down", 440_000],
      ["down", 490_000],
      ["tick", 529_999],
      ["tick", 530_000],
    ),
    [13, down],
  ],
])("cancels %s", (_name, events, [index, reason]) => {
  const reasons = judged(events)
  const stopped = reasons.findIndex((given) => given !== undefined)

  expect([stopped, reasons[stopped]]).toEqual([index, reason])
})

it("cancels when nothing has come for 60 s, also before the first answer", () => {
  expect(createJudge(0).check(59_999)).toBeUndefined()
  expect(createJudge(0).check(60_000)).toBe("the node stopped answering")
})

const host = {
  machine: "pve-node-2",
  address: "192.0.2.42",
  hostKey: standInHostKey("pve-node-2"),
}

describe("withWatchdog", () => {
  const PATH = process.env.PATH
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-watch-"))
    process.env.PATH = `${dir}:${PATH}`
  })
  afterEach(() => {
    process.env.PATH = PATH
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** ssh that answers `lines` and then does `rest`. */
  const node = (lines: string, rest: string) =>
    fs.writeFileSync(
      path.join(dir, "ssh"),
      `#!/bin/sh\necho $$ > "${dir}/pid"\nprintf '${lines}'\n${rest}\n`,
      { mode: 0o755 },
    )

  const sessionRuns = () => {
    const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"))
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      const stop = () => reject(signal.reason)
      if (signal.aborted) stop()
      else signal.addEventListener("abort", stop)
    })

  it("cancels the work when the session with the node ends", async () => {
    node("ok\\n", "sleep 1")

    await expect(withWatchdog(host, untilAborted)).rejects.toThrow(
      "The watchdog cancelled the setup: the session with the node ended.",
    )
  }, 30_000)

  it("starts no work when the node never answers", async () => {
    node("", "exit 255")
    const work = jest.fn()

    await expect(withWatchdog(host, work)).rejects.toThrow(
      "The watchdog cancelled the setup",
    )
    expect(work).not.toHaveBeenCalled()
  }, 30_000)

  it("cancels also when the note of it cannot be written", async () => {
    node("ok\\n", "sleep 1")
    // A folder where the file for the receipt's notes should be.
    process.env.HOME_OPS_NOTES = dir

    try {
      await expect(withWatchdog(host, untilAborted)).rejects.toThrow(
        "The watchdog cancelled the setup: the session with the node ended.",
      )
    } finally {
      delete process.env.HOME_OPS_NOTES
    }
  }, 30_000)

  it("ends the session once the work is done", async () => {
    node("ok\\n", "exec sleep 60")

    await expect(withWatchdog(host, async () => "done")).resolves.toBe("done")
    for (let tries = 0; sessionRuns() && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(sessionRuns()).toBe(false)
  }, 30_000)
})

// The node's own log names the account only once ssh has sent it, which is after the key check.
const withServer = sshdAvailable ? it : it.skip
withServer(
  "starts no work and signs in to nothing when the node shows another key",
  () =>
    withSshServers(async ({ serve, accountKnownHosts }) => {
      const server = await serve(host.machine, host.address)
      // The operator's own settings trust the key it shows, so only the saved one can refuse it.
      fs.writeFileSync(
        accountKnownHosts,
        `${host.address} ${server.host.hostKey}\n`,
      )
      const work = jest.fn()

      await expect(
        withWatchdog({ ...server.host, hostKey: host.hostKey }, work),
      ).rejects.toThrow("the session with the node ended")

      expect(work).not.toHaveBeenCalled()
      expect(server.log()).toContain("Connection closed by")
      expect(server.log()).not.toContain("andrew")
    }),
  30_000,
)
