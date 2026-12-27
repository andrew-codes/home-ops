import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { kubectl } from "@ha/kubectl"
import fs from "fs/promises"
import path from "path"

// The environment picks both the cluster that is read and the file that is
// written, so a value that names neither cluster stops here, before any read.
const selectEnvironment = async (
  configurationApi: ConfigurationApi<Configuration>,
  option: unknown,
): Promise<string> => {
  if (option === undefined) {
    return configurationApi.get("env")
  }
  if (option !== "ci" && option !== "production") {
    throw new Error(
      `Unknown sealing environment: "${option}". Use --env=ci or --env=production.`,
    )
  }
  return option
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options?: { env?: unknown },
): Promise<void> => {
  const env = await selectEnvironment(configurationApi, options?.env)
  const kube = kubectl(env)

  const publicKey = await kube.exec(`kubeseal --fetch-cert \
--controller-name=sealed-secrets-controller \
--controller-namespace=default`)
  await fs.writeFile(path.join(__dirname, `../keys/${env}.pub`), publicKey, {
    encoding: "utf8",
    mode: 0o600,
  })
}

export default run
