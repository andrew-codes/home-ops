import { describe, expect, jest, test } from "@jest/globals"
import { playUntilReachable } from "../deploy"

// Stand-in for one run of the play: each call returns the next status the test
// lists, as ansible-playbook would (0 done, 2 a host failed, 4 a host unreachable,
// null killed by a signal). The steps it lists are what the play changed.

describe("playUntilReachable", () => {
  test("runs the play again after the machine drops before its first step", async () => {
    const statuses = [4, 0]
    const playOnce = jest.fn(async () => statuses.shift() ?? null)
    const closeConnections = jest.fn()

    await playUntilReachable(playOnce, closeConnections)

    expect(playOnce).toHaveBeenCalledTimes(2)
    expect(closeConnections).toHaveBeenCalledTimes(1)
  })

  test("runs the whole play again when the connection is lost in the middle of a step", async () => {
    // The first try changes two steps, then loses the connection during the third.
    const tries = [
      { ran: ["packages", "folders"], status: 4 },
      { ran: ["packages", "folders", "k3s", "flux"], status: 0 },
    ]
    const steps: string[] = []
    const playOnce = jest.fn(async () => {
      const next = tries.shift()
      steps.push(...(next?.ran ?? []))
      return next?.status ?? null
    })

    await playUntilReachable(playOnce, jest.fn())

    expect(playOnce).toHaveBeenCalledTimes(2)
    expect(steps).toEqual([
      "packages",
      "folders",
      "packages",
      "folders",
      "k3s",
      "flux",
    ])
  })

  test("does not run the play again when a host failed after a step ran", async () => {
    const playOnce = jest.fn(async () => 2)
    const closeConnections = jest.fn()

    await expect(
      playUntilReachable(playOnce, closeConnections),
    ).rejects.toThrow("status 2")
    expect(playOnce).toHaveBeenCalledTimes(1)
    expect(closeConnections).not.toHaveBeenCalled()
  })

  test("does not run the play again when it was killed by a signal", async () => {
    const playOnce = jest.fn(async () => null)

    await expect(playUntilReachable(playOnce, jest.fn())).rejects.toThrow(
      "status none",
    )
    expect(playOnce).toHaveBeenCalledTimes(1)
  })

  test("gives up after three tries when the machine stays unreachable", async () => {
    const playOnce = jest.fn(async () => 4)
    const closeConnections = jest.fn()

    await expect(
      playUntilReachable(playOnce, closeConnections),
    ).rejects.toThrow("stopped answering in 3 tries")
    expect(playOnce).toHaveBeenCalledTimes(3)
    expect(closeConnections).toHaveBeenCalledTimes(2)
  })
})
