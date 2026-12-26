import { spawnSync } from "node:child_process"
import path from "node:path"

// HOO-781 requires an isolation probe before the first job, including after a restart.
test("the reset service stays held until a probe passes or an operator releases it", () => {
  const result = spawnSync(
    "python3",
    ["-B", path.join(__dirname, "initial_hold_test.py"), "-v"],
    { encoding: "utf8", timeout: 30_000 },
  )

  expect({
    status: result.status,
    error: result.status === 0 ? undefined : result.stderr,
  }).toEqual({ status: 0, error: undefined })
})
