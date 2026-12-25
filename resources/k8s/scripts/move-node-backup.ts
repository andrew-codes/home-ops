import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import runMove from "./move-node"

/** Runs the move in backup mode. See move-node.ts. */
export default (configurationApi: ConfigurationApi<Configuration>) => runMove(configurationApi, "backup")
