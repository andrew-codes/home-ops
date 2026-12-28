import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import createFluxCd from "@ha/fluxcd"
import fs from "fs/promises"
import path from "path"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const env = await configurationApi.get("env")
  const flux = createFluxCd(configurationApi)

  const readCommitted = async (file: string, pattern: RegExp) => {
    const filePath = path.join(
      __dirname,
      `../../../clusters/${env}/default/${file}`,
    )
    const value = (await fs.readFile(filePath, "utf8")).match(pattern)?.[1]
    if (!value) {
      throw new Error(`Nothing matches ${pattern} in ${filePath}`)
    }
    return value
  }
  // Bootstrap commits the branch and release it is given over the committed ones, so both come from the
  // committed files. A change of either, such as a rollback to main, then survives a rebuild.
  const branch = await readCommitted("gotk-sync.yaml", /^ {4}branch: (\S+)$/m)
  const version = await readCommitted(
    "gotk-components.yaml",
    /^# Flux Version: (v\S+)$/m,
  )

  await flux.exec(`flux bootstrap github \
  --owner=andrew-codes \
  --repository=home-ops \
  --branch=${branch} \
  --version=${version} \
  --namespace=default \
  --path=clusters/${env} \
  --personal \
  --components-extra image-reflector-controller,image-automation-controller`)
}

export default run
