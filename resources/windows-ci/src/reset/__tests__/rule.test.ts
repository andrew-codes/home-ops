import { spawnSync } from "node:child_process"
import path from "node:path"

// The plan the user approved: Windows gets a runner configuration only when the last
// thing done to its disk was the rollback, "in every case, crashes, restarts and
// power cuts included". rule_test.py holds the cases.
test("a runner configuration follows only a rollback, wherever the service is interrupted", () => {
  const result = spawnSync(
    "python3",
    ["-B", path.join(__dirname, "rule_test.py")],
    { encoding: "utf8", timeout: 290_000 },
  )

  expect({ status: result.status, output: result.stderr }).toEqual({
    status: 0,
    output: expect.stringMatching(/\d+ handovers checked\n[\s\S]*\nOK\n$/),
  })
}, 300_000)
