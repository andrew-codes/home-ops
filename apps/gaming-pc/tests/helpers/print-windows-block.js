// Prints the paste block pre-deploy.ts generates for the key list in KEYS_JSON (a JSON array),
// so a test can run the real generated text. esbuild-register is the loader the
// repo's own `invoke` executor uses to run these TypeScript scripts.
const path = require("path")
const { register } = require(
  require.resolve("esbuild-register/dist/node", {
    paths: [
      path.join(__dirname, "..", "..", "..", "..", "packages", "nx-executors"),
    ],
  }),
)
register()
const { windowsPrerequisiteBlock } = require("../../scripts/pre-deploy.ts")
process.stdout.write(
  windowsPrerequisiteBlock(
    JSON.parse(process.env.KEYS_JSON || process.argv[2]),
  ),
)
