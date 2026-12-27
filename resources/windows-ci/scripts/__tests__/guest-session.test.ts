// The macOS check of the connection limit showed a two-minute wait with nothing on screen:
// ssh discards what its ProxyCommand prints while it keeps a connection open. The operator
// is to see a wait while it lasts.
import { logger } from "@ha/logger"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { withGuestSession } from "../guest-session"

jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const home = fs.mkdtempSync(path.join(os.tmpdir(), "guest-session-"))
afterAll(() => fs.rmSync(home, { recursive: true, force: true }))

test("shows a wait for a free slot while it lasts", async () => {
  jest.spyOn(os, "homedir").mockReturnValue(home)

  await withGuestSession(async (vars) => {
    const now = Number(
      spawnSync(
        "python3",
        ["-c", "import time; print(time.clock_gettime(time.CLOCK_MONOTONIC))"],
        { encoding: "utf8" },
      ).stdout,
    )
    fs.mkdirSync(path.dirname(vars.connection_log), { recursive: true })
    // All three slots taken for a minute more.
    fs.writeFileSync(vars.connection_log, `${now - 60}\n`.repeat(3))
    const waiting = spawn(
      "python3",
      [
        vars.connection_limit,
        vars.connection_log,
        "127.0.0.1",
        "1",
        vars.connection_notices,
      ],
      { stdio: "ignore" },
    )
    try {
      for (
        let tries = 0;
        !jest.mocked(logger.info).mock.calls.length;
        tries++
      ) {
        if (tries > 100) throw new Error("The wait was not shown.")
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(waiting.exitCode).toBeNull()
    } finally {
      waiting.kill()
    }
  })

  expect(logger.info).toHaveBeenCalledWith(
    expect.stringMatching(/^Waiting \d+ s for a free slot/),
  )
}, 60_000)
