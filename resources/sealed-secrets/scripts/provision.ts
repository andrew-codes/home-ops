import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { kubectl } from "@ha/kubectl"
import fs from "fs/promises"
import path from "path"

const fetchCertificate = `kubeseal --fetch-cert \
--controller-name=sealed-secrets-controller \
--controller-namespace=default`

// kubeseal also takes every one of its flags from a SEALED_SECRETS_* variable, so
// one left in the shell can send the fetch to another cluster. An empty environment
// drops them all, and a kubeconfig named by flag has no other file to fall back to.
const fetchSelectedCertificate = `env -i PATH="$PATH" ${fetchCertificate} --kubeconfig="$KUBECONFIG"`

// Nx hands over the target's own options, its --verbose flag and whatever else was
// typed. A misspelled --env would otherwise run against the environment in 1Password.
const selectedEnvironment = ({
  module: _module,
  cwd: _cwd,
  verbose: _verbose,
  env,
  ...unexpected
}: Record<string, unknown>): "ci" | "production" | undefined => {
  if (Object.keys(unexpected).length > 0) {
    throw new Error(
      `Unexpected arguments: ${JSON.stringify(unexpected)}. Use --env=ci or --env=production to select a cluster.`,
    )
  }
  if (env !== undefined && env !== "ci" && env !== "production") {
    throw new Error(
      `Unknown sealing environment: "${env}". Use --env=ci or --env=production.`,
    )
  }
  return env
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
  options: Record<string, unknown> = {},
): Promise<void> => {
  const selected = selectedEnvironment(options)
  const env = selected ?? (await configurationApi.get("env"))
  const kube = kubectl(env)

  const publicKey = await kube.exec(
    selected ? fetchSelectedCertificate : fetchCertificate,
  )
  await fs.writeFile(path.join(__dirname, `../keys/${env}.pub`), publicKey, {
    encoding: "utf8",
    mode: 0o600,
  })
}

export default run
