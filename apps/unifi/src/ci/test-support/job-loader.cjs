// Applies then verifies against the test controller, loading the modules as the
// @ha/nx-executors invoke executor loads them for unifi:ci-verify. Jest resolves
// an import its own way, so only a separate process shows what the job loads.
const { createRequire } = require("module")
const path = require("path")

const executor = createRequire(
  path.resolve(__dirname, "../../../../../packages/nx-executors/package.json"),
)
executor("esbuild-register/dist/node").register()

const { run } = require("../run")
const { parseCiSources } = require("../config")
const { NODE, fakeController, fakeReach } = require("./controller")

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
