import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import runMove from "./move-node"

/** Sets the shared CPU type and restarts k8s-main once. See move-node.ts. */
export default (configurationApi: ConfigurationApi<Configuration>) => runMove(configurationApi, "restart")
