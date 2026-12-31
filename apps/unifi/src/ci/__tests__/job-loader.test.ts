// Intent (bug fix): unifi:ci-verify failed on the router with "policyRule is not
// a function", because the loader the job uses took a .json file for the module
// of the same name.
import { spawnSync } from "child_process"
import path from "path"

test("verify judges every rule when loaded as the job loads it", () => {
  const ran = spawnSync(
    process.execPath,
    [path.join(__dirname, "../test-support/job-loader.cjs")],
    { encoding: "utf8", timeout: 60_000 },
  )

  expect(ran.stderr).toBe("")
  expect(ran.stdout).toContain("All 24 checks passed.")
}, 90_000)
