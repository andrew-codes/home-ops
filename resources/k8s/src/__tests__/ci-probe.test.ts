import { spawnSync } from "node:child_process"
import path from "node:path"

// HOO-706 asks the probe to distinguish refused ports from open and timed-out ports.
test("the runner probe checks real isolated TCP and UDP sockets", () => {
  const arc = path.join(__dirname, "../../../../infrastructure/base/arc")
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${arc}:/arc:ro`,
      "--entrypoint",
      "python3",
      "ghcr.io/actions/actions-runner:2.339.1",
      "/arc/tests/probe-test.py",
    ],
    { encoding: "utf8", timeout: 60000 },
  )
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: expect.stringMatching(/Ran 3 tests in [\d.]+s\n\nOK\n$/),
  })
}, 65000)
