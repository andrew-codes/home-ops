// Intent (bug fix): unifi:ci-verify judges every router rule under the loader
// its job uses, not only under Jest.
import { spawnSync } from "child_process"
import path from "path"

// Applies then verifies against the test controller, loading the modules as the
// @ha/nx-executors invoke executor loads them for unifi:ci-verify. Jest resolves
// an import its own way, so only a separate process shows what the job loads.
const load = `const { createRequire } = require("module")
const path = require("path")

const executor = createRequire(
  path.resolve("../../../../packages/nx-executors/package.json"),
)
executor("esbuild-register/dist/node").register()

const { run } = require("./run")
const { parseCiSources } = require("./config")
const { NODE, fakeController, fakeReach } = require("./test-support/controller")

const main = async () => {
  const controller = fakeController()
  const deps = {
    session: controller.session,
    sources: parseCiSources({ macbookIps: "10.9.0.20", k8sIp: "10.9.0.10" }),
    node: NODE,
    reach: fakeReach(),
  }
  await run("apply", {
    ...deps,
    env: { UNIFI_CI: "apply" },
    out: () => undefined,
  })
  await run("verify", { ...deps, env: {}, out: (line) => console.log(line) })
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
`

test("verify judges every rule when loaded as the job loads it", () => {
  const ran = spawnSync(process.execPath, ["-e", load], {
    // What the script names is found from here.
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
    timeout: 60_000,
  })

  expect(ran.stderr).toBe("")
  expect(ran.stdout).toContain("All 24 checks passed.")
}, 90_000)
