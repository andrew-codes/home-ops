// Intent (bug fix): unifi:ci-verify judges every router rule under the loader
// its job uses, not only under Jest.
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
