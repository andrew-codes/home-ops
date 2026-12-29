import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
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
  // The question for the host key, which offers no login, ends without an answer.
  `#!/bin/sh
case "$*" in *PubkeyAuthentication=no*) exit 255 ;; esac
cat "$STANDIN_LISTING"
`,
  { mode: 0o755 },
)

const env = {
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  STANDIN_LISTING: listing,
}
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const pveNext = {
  machine: "pve-next",
  address: "pve-next.local",
  hostKey: standInHostKey("pve-next"),
}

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
    await expect(runningNode(pveNext, "120144", env)).resolves.toBe("pve-next")
  })

  it("resolves to no node when no guest has the ID, so a rebuild creates the VM on the target", async () => {
    clusterWith([{ vmid: 100, node: "pve-next" }])
    await expect(runningNode(pveNext, "120144", env)).resolves.toBeUndefined()
  })

  it("refuses when a container holds the ID, since the VM cannot take it", async () => {
    clusterWith([{ vmid: 120144, node: "pve-next", type: "lxc" }])
    await expect(runningNode(pveNext, "120144", env)).rejects.toThrow(
      "found 0 (and 1 other guest with that ID)",
    )
  })

  // The node gives the check no answer and another machine answers after it, over a connection the
  // account already had open, on which ssh would look at no key.
  ;(sshdAvailable ? it : it.skip)(
    "asks nobody else over a connection that was left open",
    () =>
      withSshServers(async (servers) => {
        const node = await servers.serve("pve-next", "192.0.2.1")
        const saved = node.host
        await node.rebuild()
        servers.leaveConnectionOpen(saved.address)
        servers.silentAtTheCheck(saved.address)

        await expect(runningNode(saved, "120144")).rejects.toThrow(
          "Host key verification failed",
        )
      }),
    30_000,
  )
})
