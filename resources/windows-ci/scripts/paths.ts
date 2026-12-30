import path from "path"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const deploymentDir = path.join(__dirname, "..", "src", "deployment")
const resetDir = path.join(__dirname, "..", "src", "reset")
const probeScript = path.join(
  __dirname,
  "../../../infrastructure/base/arc/probe.py",
)
const controlAgent = path.join(
  __dirname,
  "../../../infrastructure/base/arc/isolation-job/control_agent.py",
)
const storageVars = path.join(
  __dirname,
  "../../k8s/src/deployment/vars/storage-network.yml",
)
const terraformDataDir = path.join(__dirname, "..", ".terraform")

export {
  controlAgent,
  deploymentDir,
  probeScript,
  provisionDir,
  resetDir,
  storageVars,
  terraformDataDir,
}
