import { spawnSync } from "node:child_process"
import path from "node:path"

const root = path.join(__dirname, "../../../..")

// HOO-1045 requires one inventory, bracketing controls and cleanup on failure.
test("CI isolation success and stop paths", () => {
  const script = path.join(
    root,
    "infrastructure/base/arc/isolation-job/tests/rehearse.sh",
  )
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    timeout: 240_000,
  })
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: expect.stringMatching(/Ran [1-9]\d* tests in [\d.]+s\n\nOK\n$/),
  })
}, 245_000)
