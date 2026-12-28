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

  // Without --version, a newer CLI installs and commits its own Flux release.
  const componentsPath = path.join(
    __dirname,
    `../../../clusters/${env}/default/gotk-components.yaml`,
  )
  const version = (await fs.readFile(componentsPath, "utf8")).match(
    /^# Flux Version: (v\S+)$/m,
  )?.[1]
  if (!version) {
    throw new Error(`No Flux version in ${componentsPath}`)
  }

  await flux.exec(`flux bootstrap github \
  --owner=andrew-codes \
  --repository=home-ops \
  --branch=flux-manifests \
  --version=${version} \
  --namespace=default \
  --path=clusters/${env} \
  --personal \
  --components-extra image-reflector-controller,image-automation-controller`)
}

export default run
