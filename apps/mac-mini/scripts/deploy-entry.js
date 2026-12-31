// The deploy, started by scripts/deploy.sh rather than Nx, so that the admin password passes
// through no Nx or yarn process. Its standard input is the password, empty when none was given.
const { readFileSync } = require("node:fs")
require("esbuild-register/dist/node").register()
const { logger } = require("@ha/logger")

const optionNames = [
  "host",
  "user",
  "sshPublicKeysFile",
  "devtools",
  "xcodeXip",
]

const parseOptions = (args) =>
  Object.fromEntries(
    args.map((arg) => {
      const match = /^--([A-Za-z]+)=(.*)$/s.exec(arg)
      if (!match || !optionNames.includes(match[1])) {
        throw new Error(
          `Unknown option ${JSON.stringify(arg)}. deploy takes ${optionNames.map((name) => `--${name}=`).join(", ")}.`,
        )
      }
      return [match[1], match[2]]
    }),
  )

const main = async () => {
  if (process.env.MAC_RUNNER_PASSWORD !== undefined) {
    throw new Error(
      "MAC_RUNNER_PASSWORD is in the deploy's environment, so every program it starts would inherit it. Start apps/mac-mini/scripts/deploy.sh, which hands it over on standard input.",
    )
  }
  const options = parseOptions(process.argv.slice(2))
  const password = readFileSync(0, "utf8")
  const { default: configurationApi } = require("@ha/configuration-workspace")
  const { default: deploy } = require("./deploy")
  await deploy(
    configurationApi,
    options,
    password === "" ? undefined : password,
  )
}

main().catch((error) => {
  logger.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
