import {
  hurryTheWait,
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import { execFileSync } from "node:child_process"
import { checkHostKeys, HostKeyRefused, withHostKeyPin } from "../index"

// Intent (HOO-1363): a script that changes something before it signs in, such as finish-install, which
// has Terraform change the VM first, goes on only when every machine has shown its saved key. A
// silent one is waited for, and stops the script when it stays silent.

let said: jest.SpyInstance
beforeEach(() => {
  said = jest.spyOn(process.stderr, "write").mockReturnValue(true)
})
afterEach(() => jest.restoreAllMocks())
/** Whether the run says that it waits for a silent machine. */
const waiting = () => said.mock.calls.length > 0

/** The wait begins, and all but its last 3 seconds are over. */
const lastSecondsOfTheWait = () => {
  const now = performance.now.bind(performance)
  jest
    .spyOn(performance, "now")
    .mockImplementation(() => now() + 57_000)
    .mockImplementationOnce(now)
}

/** What the check of these machines failed with, and how many seconds it took. */
const failureOf = async (...asked: Parameters<typeof checkHostKeys>) => {
  const started = Date.now()
  const failure = await checkHostKeys(...asked).then(
    () => undefined,
    (error: Error) => error,
  )
  return { failure, seconds: (Date.now() - started) / 1000 }
}

;(sshdAvailable ? describe : describe.skip)("checkHostKeys", () => {
  test("passes only when each machine shows its saved key", () =>
    withSshServers(async (servers) => {
      const node = await servers.serve("pve-next", "192.0.2.1")
      const nas = await servers.serve("truenas", "192.0.2.2")
      const saved = [node.host, nas.host]
      await checkHostKeys(saved)
      await checkHostKeys(saved.slice(0, 1))

      await nas.rebuild()
      const { failure } = await failureOf(saved)
      expect(failure).toBeInstanceOf(HostKeyRefused)
      expect(failure?.message).toContain("truenas (192.0.2.2)")
      expect(failure?.message).not.toMatch(/pve-next|jump host/)
      expect([node.signIns(), nas.signIns()]).toEqual([0, 0])
    }))

  test.each([1, 2])(
    "stops for a silent machine when it is asked about %d",
    (count) =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const nas = await servers.serve("truenas", "192.0.2.2")
        await node.stop()
        hurryTheWait()

        const { failure } = await failureOf(
          [node.host, nas.host].slice(0, count),
        )

        expect(failure?.message).toMatch(
          /signed in to none of its machines and sent nothing\.\n {2}pve-next \(192\.0\.2\.1\): .*Connection refused/,
        )
        expect(failure?.message).not.toContain("truenas")
      }),
  )

  test(
    "waits for one that comes back with its saved key",
    () =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        await node.stop()
        const running = servers.alongside((signal) =>
          withHostKeyPin([node.host], async () => {}, {
            everyAnswer: true,
            signal,
          }),
        )
        await running.until(waiting)
        await node.start()
        await running
      }),
    100_000,
  )

  test(
    "counts only the key of the machine behind a jump host",
    () =>
      withSshServers(async (servers) => {
        const jump = await servers.serve("jump", "192.0.2.3")
        const node = await servers.serve("pve-next", "192.0.2.1")
        const saved = [node.host]
        servers.leadThrough(node.address, jump)
        await checkHostKeys(saved)
        expect(jump.signIns()).toBe(1)

        await node.rebuild()
        const refused = await failureOf(saved)
        expect(refused.failure).toBeInstanceOf(HostKeyRefused)
        const [, presented] = execFileSync("ssh-keygen", ["-lf", "-"], {
          input: node.host.hostKey,
          encoding: "utf8",
        }).split(" ")
        expect(refused.failure?.message).toContain(`, presented ${presented}\n`)

        await node.stop()
        hurryTheWait()
        const silent = await failureOf(saved)
        for (const { failure } of [refused, silent]) {
          expect(failure?.message).toContain(
            "The way to pve-next goes through a jump host of your ssh settings, which may have signed you in.",
          )
        }
        expect(silent.failure?.message).toContain("ssh got no answer within 60")
        expect(node.signIns()).toBe(0)
      }),
    60_000,
  )

  test(
    "names every refused machine without waiting out one that hangs",
    () =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const nas = await servers.serve("truenas", "192.0.2.2")
        const witness = await servers.serve("pbs", "192.0.2.4")
        const saved = [node.host, nas.host, witness.host]
        node.hang()
        await nas.rebuild()
        await witness.rebuild()

        const { failure, seconds } = await failureOf(saved)

        expect(failure).toBeInstanceOf(HostKeyRefused)
        expect(failure?.message).toContain("truenas (192.0.2.2)")
        expect(failure?.message).toContain("pbs (192.0.2.4)")
        expect(failure?.message).not.toContain("pve-next")
        // ssh alone would give the one that hangs 10.
        expect(seconds).toBeLessThan(8)
      }),
    30_000,
  )

  test(
    "cuts off a question that is still open when the wait ends",
    () =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        node.hang()
        lastSecondsOfTheWait()

        const { failure, seconds } = await failureOf([node.host])

        expect(failure?.message).toContain(
          "ssh got no answer within 60 seconds",
        )
        expect(seconds).toBeLessThan(8)
      }),
    30_000,
  )

  test.each([
    ["a signature that is not that key's", "forged"],
    ["nothing after its signature", "missing"],
  ] as const)(
    "does not count a machine that shows its saved key with %s",
    (_what, end) =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const nas = await servers.serve("truenas", "192.0.2.2")
        const saved = [node.host, nas.host]
        await servers.cutShort(node.address, end)
        const use = jest.fn(async () => {})

        // The only machine of a run is left to that run's own ssh, as a silent one is.
        await withHostKeyPin(saved.slice(0, 1), use)
        expect(use).toHaveBeenCalledTimes(1)
        lastSecondsOfTheWait()
        const failure = await withHostKeyPin(saved, use).catch(
          (error: Error) => error,
        )

        expect(String(failure)).toContain("ssh got no answer within 60 seconds")
        expect(String(failure)).toContain("pve-next (192.0.2.1)")
        expect(String(failure)).not.toContain("truenas")
        expect(use).toHaveBeenCalledTimes(1)
        expect([node.signIns(), nas.signIns()]).toEqual([0, 0])
      }),
    60_000,
  )

  test(
    "ends the wait with the reason of the signal that stops it",
    () =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const nas = await servers.serve("truenas", "192.0.2.2")
        await node.stop()
        const stop = new AbortController()
        const use = jest.fn(async () => {})
        const running = servers.alongside((signal) =>
          withHostKeyPin([node.host, nas.host], use, {
            signal: AbortSignal.any([stop.signal, signal]),
          }),
        )
        await running.until(waiting)
        stop.abort(new Error("stopped by the test"))
        await expect(running).rejects.toThrow("stopped by the test")
        expect(use).not.toHaveBeenCalled()
      }),
    100_000,
  )
})
