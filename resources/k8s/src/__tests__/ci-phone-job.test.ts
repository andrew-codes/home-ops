import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"

const skipReason =
  !process.env.CI && !process.env.GITHUB_ACTIONS && !existsSync("/usr/bin/ruby")
    ? " (/usr/bin/ruby is missing)"
    : ""
const rehearsal = skipReason ? test.skip : test

// HOO-1045 requires one inventory, bracketing controls and cleanup on failure.
rehearsal(
  `CI isolation success and stop paths${skipReason}`,
  () => {
    const script = path.join(
      __dirname,
      "../../../../infrastructure/base/arc/isolation-job/tests/rehearse.sh",
    )
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      timeout: 240_000,
    })
    expect({ status: result.status, stderr: result.stderr }).toEqual({
      status: 0,
      stderr: expect.stringMatching(/Ran [1-9]\d* tests in [\d.]+s\n\nOK\n$/),
    })
  },
  245_000,
)
