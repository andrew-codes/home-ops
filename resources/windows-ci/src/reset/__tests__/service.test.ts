import { spawnSync } from "node:child_process"
import path from "node:path"
import { hasPwsh } from "../../test-support/windows"

// The plan the user approved: each job gets a clean machine from the node's service, and
// "no log holds the key, a token or a configuration". service_test.py holds the cases.
;(hasPwsh ? test : test.skip)(
  "the reset service gives each job a clean machine and logs no secret",
  () => {
    const result = spawnSync(
      "python3",
      ["-B", path.join(__dirname, "service_test.py")],
      { encoding: "utf8", timeout: 240_000 },
    )

    expect({ status: result.status, output: result.stderr }).toEqual({
      status: 0,
      output: expect.stringMatching(/Ran 5 tests[\s\S]*\nOK\n$/),
    })
  },
  250_000,
)
