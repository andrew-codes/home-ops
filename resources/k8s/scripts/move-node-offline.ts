import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import runMove from "./move-node"

/**
 * Stops k8s-main and copies it offline to pve-node-2. Explicit only: the move mode never falls
 * back to this copy. See move-node.ts.
 */
export default (configurationApi: ConfigurationApi<Configuration>) => runMove(configurationApi, "offline")
