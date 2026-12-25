import path from "path"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const deploymentDir = path.join(__dirname, "..", "src", "deployment")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

export { deploymentDir, provisionDir, terraformDataDir }
