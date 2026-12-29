import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createJudge, withWatchdog } from "../watchdog"

// HOO-1144: "a stop and cancel path for the node watchdog".

jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

type Sample = { text: "ok" | "down" | "?"; after: number }

// Rule: the watch cancels at the first answer that comes 60 s or more after the one before, or 4
// minutes or more after the first of the down answers that no ok has ended, whatever it says, or that
// is neither ok nor down; else never.
const expectedStop = (samples: Sample[]): number => {
  let at = 0
  let downSince: number | undefined
  for (const [index, sample] of samples.entries()) {
    at += sample.after
    if (sample.after >= 60_000) return index
    if (downSince !== undefined && at - downSince >= 240_000) return index
    if (sample.text === "?") return index
    downSince = sample.text === "ok" ? undefined : (downSince ?? at)
  }
  return -1
}

it("cancels exactly when the VM stayed down for 4 minutes or the node stopped answering", () => {
  const kinds: Sample[] = [
    { text: "ok", after: 50_000 },
    // Five of these are 4 minutes to the millisecond.
    { text: "down", after: 48_000 },
    { text: "down", after: 59_999 },
    { text: "ok", after: 60_000 },
    { text: "?", after: 50_000 },
  ]
  const wrong: string[] = []
  // Every order of up to 8 of these answers.
  const walk = (samples: Sample[]) => {
    const judge = createJudge(0)
    let at = 0
    const stopped = samples.findIndex((sample) => {
      at += sample.after
      return judge.line(sample.text, at) !== undefined
    })
    if (stopped !== expectedStop(samples)) wrong.push(JSON.stringify(samples))
    if (samples.length < 8 && stopped === -1) {
      kinds.forEach((kind) => walk([...samples, kind]))
    }
  }
  walk([])

  expect(wrong.slice(0, 3)).toEqual([])
})

it("cancels when nothing has come for 60 s, also before the first answer", () => {
  expect(createJudge(0).check(59_999)).toBeUndefined()
  expect(createJudge(0).check(60_000)).toBe("the node stopped answering")
})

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

    await expect(withWatchdog("192.0.2.42", untilAborted)).rejects.toThrow(
      "The watchdog cancelled the setup: the session with the node ended.",
    )
  }, 30_000)

  it("starts no work when the node never answers", async () => {
    node("", "exit 255")
    const work = jest.fn()

    await expect(withWatchdog("192.0.2.42", work)).rejects.toThrow(
      "The watchdog cancelled the setup",
    )
    expect(work).not.toHaveBeenCalled()
  }, 30_000)

  it("cancels also when the note of it cannot be written", async () => {
    node("ok\\n", "sleep 1")
    // A folder where the file for the receipt's notes should be.
    process.env.HOME_OPS_NOTES = dir

    try {
      await expect(withWatchdog("192.0.2.42", untilAborted)).rejects.toThrow(
        "The watchdog cancelled the setup: the session with the node ended.",
      )
    } finally {
      delete process.env.HOME_OPS_NOTES
    }
  }, 30_000)

  it("ends the session once the work is done", async () => {
    node("ok\\n", "exec sleep 60")

    await expect(withWatchdog("192.0.2.42", async () => "done")).resolves.toBe(
      "done",
    )
    for (let tries = 0; sessionRuns() && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(sessionRuns()).toBe(false)
  }, 30_000)
})
