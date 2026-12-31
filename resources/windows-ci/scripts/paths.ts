import path from "path"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const deploymentDir = path.join(__dirname, "..", "src", "deployment")
const resetDir = path.join(__dirname, "..", "src", "reset")
const probeScript = path.join(
  __dirname,
  "../../../infrastructure/base/arc/probe.py",
)
const targetsScript = path.join(
  __dirname,
  "../../../infrastructure/base/arc/targets.py",
)
const storageControlScript = path.join(
  __dirname,
  "../../../infrastructure/base/arc/isolation-job/storage_control.py",
)
const storageVars = path.join(
  __dirname,
  "../../k8s/src/deployment/vars/storage-network.yml",
)
const terraformDataDir = path.join(__dirname, "..", ".terraform")

export {
  deploymentDir,
  probeScript,
  provisionDir,
  resetDir,
  storageControlScript,
  storageVars,
  targetsScript,
  terraformDataDir,
}
