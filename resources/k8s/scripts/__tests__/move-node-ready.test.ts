import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { kubectlScript, waitForNodeReady } from "../move-node"

// Intent: HOO-990, the move command waits for the Kubernetes node k8s-main to be Ready before it
// says the move is done, and fails when kubectl does not see it Ready. A stand-in kubectl and op
// on the PATH record their arguments; the real kubeconfig is never read here.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-move-ready-"))
const bin = path.join(dir, "bin")
const log = path.join(dir, "kubectl.log")
// KUBECONFIG names an empty file, so a stand-in that reached the real cluster would find nothing.
const emptyKubeconfig = path.join(dir, "empty-kubeconfig")
// kubectl is not on the PATH, so the command runs only the stand-in KUBECTL names.
const kubectlStandin = path.join(dir, "standin", "kubectl")
fs.mkdirSync(bin)
fs.mkdirSync(path.dirname(kubectlStandin))
fs.writeFileSync(emptyKubeconfig, "")
fs.writeFileSync(
  kubectlStandin,
  `#!/bin/sh\necho "$@" >> "$STANDIN_LOG"\nexit "$STANDIN_RC"\n`,
  { mode: 0o755 },
)
fs.writeFileSync(path.join(bin, "op"), "#!/bin/sh\necho stand-in-kubeconfig\n", {
  mode: 0o755,
})

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const envWith = (rc: number) => ({
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  KUBECTL: kubectlStandin,
  KUBECONFIG: emptyKubeconfig,
  STANDIN_LOG: log,
  STANDIN_RC: String(rc),
})

describe("waiting for the k8s-main node", () => {
  it("resolves when kubectl sees the node Ready, and waits on that node", async () => {
    await expect(waitForNodeReady(envWith(0))).resolves.toBeUndefined()
    expect(fs.readFileSync(log, "utf8")).toContain("wait --for=condition=Ready node/k8s-main")
  })

  it("rejects when kubectl does not see the node Ready in time", async () => {
    await expect(waitForNodeReady(envWith(1))).rejects.toThrow("kubectl exited 1")
  })

  it("reads the kubeconfig from 1Password into kubectl, not into a file", () => {
    expect(kubectlScript).toContain("--kubeconfig <(op read 'op://home-ops/k8s-firstmate-readonly/kubeconfig')")
  })
})
