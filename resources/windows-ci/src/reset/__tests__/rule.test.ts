import { spawnSync } from "node:child_process"
import path from "node:path"

// Nx forces colour on its tasks, and Python 3.14 then colours unittest's "OK".
const env = { ...process.env, PYTHON_COLORS: "0" }

// The plan the user approved: Windows gets a runner configuration only when the last
// thing done to its disk was the rollback, "in every case, crashes, restarts and
// power cuts included". rule_test.py holds the cases.
// A hang guard, not a speed limit: the cases take about six CPU-minutes, so a runner that
// shares its cores with other test projects needs several times an idle computer's run.
const hang = 900_000

test(
  "a runner configuration follows only a rollback, wherever the service is interrupted",
  () => {
    const result = spawnSync(
      "python3",
      ["-B", path.join(__dirname, "rule_test.py")],
      { encoding: "utf8", env, timeout: hang },
    )

    expect({ status: result.status, output: result.stderr }).toEqual({
      status: 0,
      output: expect.stringMatching(/\d+ handovers checked\n[\s\S]*\nOK\n$/),
    })
  },
  hang + 10_000,
)
