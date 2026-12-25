import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runningNode } from "../vm-node"

// Intent: HOO-990, provision refuses while Proxmox says the VM runs on another node. This reads
// where the VM runs through a stand-in ssh that prints the cluster's VM list.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-vm-node-"))
const bin = path.join(dir, "bin")
const listing = path.join(dir, "cluster.json")
fs.mkdirSync(bin)
fs.writeFileSync(
  path.join(bin, "ssh"),
  `#!/bin/sh\ncat "$STANDIN_LISTING"\n`,
  { mode: 0o755 },
)

const env = {
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  STANDIN_LISTING: listing,
}
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const clusterWith = (vms: { vmid: number; node: string; type?: string }[]) => {
  fs.writeFileSync(
    listing,
    JSON.stringify([
      { type: "node", node: "pve-next" },
      ...vms.map((vm) => ({ type: vm.type ?? "qemu", ...vm })),
    ]),
  )
}

describe("where Proxmox runs the k8s-main VM", () => {
  it("reads the node of the VM with the given ID", async () => {
    clusterWith([
      { vmid: 100, node: "pve-node-2" },
      { vmid: 120144, node: "pve-next" },
    ])
    await expect(runningNode("pve-next.local", "120144", env)).resolves.toBe("pve-next")
  })

  it("refuses when no VM has the ID, so provision never guesses", async () => {
    clusterWith([{ vmid: 100, node: "pve-next" }])
    await expect(runningNode("pve-next.local", "120144", env)).rejects.toThrow(
      "found 0",
    )
  })

  it("does not count a container with the same number as the VM", async () => {
    clusterWith([{ vmid: 120144, node: "pve-next", type: "lxc" }])
    await expect(runningNode("pve-next.local", "120144", env)).rejects.toThrow(
      "found 0",
    )
  })
})

