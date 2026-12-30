import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { standInHostKey } from "../../test-support/host-keys"
import { saveRebuiltHostKey } from "../save-host-key"

jest.mock("node:child_process", () => ({ spawn: jest.fn() }))

const ended = (code: number) =>
  (spawn as jest.Mock).mockImplementation(() => {
    const child = new EventEmitter()
    process.nextTick(() => child.emit("exit", code))
    return child
  })

const holder = {
  machine: "pve-next" as const,
  address: "192.0.2.5",
  hostKey: standInHostKey("pve-next"),
}

// The command itself runs against real SSH servers in scripts/tests/auto-save-host-key.test.sh.
test("the key is read through the host this run checked, and no other", async () => {
  ended(0)
  await saveRebuiltHostKey("windows-dev", holder, 900)
  expect((spawn as jest.Mock).mock.calls).toEqual([
    [
      expect.stringMatching(/scripts\/bin\/save-host-key$/),
      ["windows-dev", "--through", "pve-next", "--wait", "900"],
      { stdio: "inherit" },
    ],
  ])
})

test("a key that was not saved stops the run and names the command for that same host", async () => {
  ended(1)
  await expect(saveRebuiltHostKey("k8s-main", holder)).rejects.toThrow(
    "run: scripts/bin/save-host-key k8s-main --through pve-next",
  )
})
