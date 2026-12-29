import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import { checkHostKeys, HostKeyRefused, withHostKeyPin } from "../index"

// Intent (HOO-1363): a script that changes something before it signs in, such as finish-install, which
// has Terraform change the VM first, goes on only when every machine has shown its saved key. A
// silent one is waited for, and stops the script when it stays silent.

/** Runs the clock of the wait for a silent machine 60 times as fast. */
const hurryTheWait = () => {
  const now = Date.now
  const start = now()
  jest.spyOn(Date, "now").mockImplementation(() => start + (now() - start) * 60)
}

let said: jest.SpyInstance
beforeEach(() => {
  said = jest.spyOn(process.stderr, "write").mockReturnValue(true)
})
afterEach(() => jest.restoreAllMocks())
const waiting = async () => {
  while (said.mock.calls.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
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
      const refusal = await checkHostKeys(saved).catch((error) => error)
      expect(refusal).toBeInstanceOf(HostKeyRefused)
      expect(refusal.message).toContain("truenas (192.0.2.2)")
      expect(refusal.message).not.toContain("pve-next")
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

        const failure = await checkHostKeys(
          [node.host, nas.host].slice(0, count),
        ).catch((error) => error)

        expect(failure.message).toMatch(
          /signed in to no machine and sent nothing\.\n {2}pve-next \(192\.0\.2\.1\): .*Connection refused/,
        )
        expect(failure.message).not.toContain("truenas")
      }),
  )

  test("waits for one that comes back with its saved key", () =>
    withSshServers(async (servers) => {
      const node = await servers.serve("pve-next", "192.0.2.1")
      await node.stop()
      const running = checkHostKeys([node.host])
      await waiting()
      await node.start()
      await running
    }))

  test("ends the wait with the reason of the signal that stops it", () =>
    withSshServers(async (servers) => {
      const node = await servers.serve("pve-next", "192.0.2.1")
      const nas = await servers.serve("truenas", "192.0.2.2")
      await node.stop()
      const stop = new AbortController()
      const use = jest.fn(async () => {})
      const running = withHostKeyPin([node.host, nas.host], use, {
        signal: stop.signal,
      })
      await waiting()
      stop.abort(new Error("stopped by the test"))
      await expect(running).rejects.toThrow("stopped by the test")
      expect(use).not.toHaveBeenCalled()
    }))
})
