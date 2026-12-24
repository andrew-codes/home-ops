import path from "path"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const deploymentDir = path.join(__dirname, "..", "src", "deployment")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

// packages/kubectl reads the kubeconfig of an env from resources/k8s, for every cluster.
const kubeconfigPath = path.join(
  __dirname,
  "..",
  "..",
  "k8s",
  "._secrets",
  "ci",
  ".kube",
  "config",
)

export { deploymentDir, kubeconfigPath, provisionDir, terraformDataDir }
