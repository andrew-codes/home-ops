import path from "path"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const deploymentDir = path.join(__dirname, "..", "src", "deployment")
const resetDir = path.join(__dirname, "..", "src", "reset")
const probeScript = path.join(
  __dirname,
  "../../../infrastructure/base/arc/probe.py",
)
const terraformDataDir = path.join(__dirname, "..", ".terraform")

export { deploymentDir, probeScript, provisionDir, resetDir, terraformDataDir }
