import { spawnSync } from "node:child_process"
import path from "node:path"
import { hasPwsh } from "../../test-support/windows"

// Nx forces colour on its tasks, and Python 3.14 then colours unittest's "OK".
const env = { ...process.env, PYTHON_COLORS: "0" }

// The plan the user approved: each job gets a clean machine from the node's service, and
// "no log holds the key, a token or a configuration". service_test.py holds the cases.
;(hasPwsh ? test : test.skip)(
  "the reset service gives each job a clean machine and logs no secret",
  () => {
    const result = spawnSync(
      "python3",
      ["-B", path.join(__dirname, "service_test.py")],
      { encoding: "utf8", env, timeout: 240_000 },
    )

    expect({ status: result.status, output: result.stderr }).toEqual({
      status: 0,
      output: expect.stringMatching(/Ran 6 tests[\s\S]*\nOK\n$/),
    })
  },
  250_000,
)
