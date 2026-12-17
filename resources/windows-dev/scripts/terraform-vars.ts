import path from "path"
import {
  apiUsername,
  diskStorage,
  gpuAudioMappingId,
  gpuMappingId,
  nodeName,
  vmId,
} from "./vm"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

/** What provision.tf takes. `provision` and `plan` must describe the same VM. */
const terraformVars = (
  pveHost: string,
  pmPassword: string,
  installMedia: boolean,
) => ({
  pmApiUrl: `https://${pveHost}:8006/api2/json`,
  pmUsername: apiUsername,
  pmPassword,
  targetNode: nodeName,
  vmId,
  diskStorage,
  gpuMappingId,
  gpuAudioMappingId,
  installMedia,
})

export { provisionDir, terraformDataDir, terraformVars }
