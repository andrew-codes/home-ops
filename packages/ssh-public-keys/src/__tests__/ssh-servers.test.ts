import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type { SshServers } from "@ha/ssh-public-keys/test-support/ssh-servers"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

// Intent (HOO-1363): a test that fails while the code it tests still runs, or hangs, leaves no
// server, folder or run behind for the tests after it.

/** Runs `body` with a server, and says what it failed with and whether the server and its folder are still there. */
const failing = async (
  body: (servers: SshServers, there: () => boolean) => Promise<void>,
) => {
  let dir = ""
  let daemon = 0
  const runs = () => {
    try {
      return process.kill(daemon, 0)
    } catch {
      return false
    }
  }
  const failure = await withSshServers(async (servers) => {
    const { address } = await servers.serve("pve-next", "192.0.2.1")
    dir = servers.dir
    daemon = Number(readFileSync(path.join(dir, `pid-${address}`), "utf8"))
    await body(servers, () => existsSync(dir) && runs())
  }).then(
    () => "",
    (error: Error) => error.message,
  )
  for (let turn = 0; runs() && turn < 40; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { failure, left: { folder: existsSync(dir), server: runs() } }
}
const nothing = { folder: false, server: false }

;(sshdAvailable ? describe : describe.skip)("a test with SSH servers", () => {
  test.each([
    [
      "does not see what it waits for",
      "1 seconds were over before the test saw what it waited for",
      () => false,
    ],
    ["fails after it saw it", "an assertion failed", () => true],
  ])(
    "that %s stops its run, and only then takes the servers away",
    async (_when, reason, seen) => {
      const thereAtTheEnd: boolean[] = []
      const { failure, left } = await failing(async (servers, there) => {
        // It takes a moment to end once it is stopped, as a play does.
        const running = servers.alongside(
          (signal) =>
            new Promise<void>((resolve) =>
              signal.addEventListener("abort", () =>
                setTimeout(() => {
                  thereAtTheEnd.push(there())
                  resolve()
                }, 300),
              ),
            ),
        )
        await running.until(seen, 1)
        throw new Error("an assertion failed")
      })
      expect(failure).toBe(reason)
      expect(thereAtTheEnd).toEqual([true])
      expect(left).toEqual(nothing)
    },
  )

  test("takes the servers away when its run does not stop", async () => {
    const { failure, left } = await failing(async (servers) => {
      await servers
        .alongside(() => new Promise<void>(() => {}))
        .until(() => false, 1)
    })
    expect(failure).toContain("1 seconds were over")
    expect(left).toEqual(nothing)
  }, 30_000)

  test("says at once when its run ends before it saw what it waits for", async () => {
    const { failure, left } = await failing(async (servers) => {
      await servers
        .alongside(async () => {
          throw new Error("the run failed")
        })
        .until(() => false)
    })
    expect(failure).toBe("The run ended before the test saw what it waited for")
    expect(left).toEqual(nothing)
  })
})
