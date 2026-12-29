import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import fs from "node:fs"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
} from "../../test-support/proxmox"

// HOO-1144: "both host keys pinned". A job's known_hosts is written from the key saved for the VM, so
// a run takes that one or nothing, and records no other.

afterAll(cleanUp)

// The key the stand-in's guest agent answers for the VM.
const guests = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGuest"
const address = "192.0.2.67"

const start = (pinned: string) => {
  const file = path.join(temporaryDirectory(), "known_hosts")
  fs.writeFileSync(file, `${address} ${pinned}\n`)
  const before = process.env.HOME_OPS_KNOWN_HOSTS
  process.env.HOME_OPS_KNOWN_HOSTS = file
  try {
    const result = runOnStandIn(
      path.join(__dirname, "..", "start.yml"),
      {},
      {
        pve_node: "node-b",
        vm_id: "30400",
        snapshot_prefix: "clean-",
        from_clean: false,
        guest_ip: address,
        wait_for_ssh: false,
        known_hosts_file: file,
      },
    )
    return { ...result, knownHosts: fs.readFileSync(file, "utf8") }
  } finally {
    if (before === undefined) delete process.env.HOME_OPS_KNOWN_HOSTS
    else process.env.HOME_OPS_KNOWN_HOSTS = before
  }
}

needsAnsible(describe)("start.yml in a job", () => {
  it("goes on when the VM answers with the job's pinned key", () => {
    const result = start(guests)

    expect(result.status).toBe(0)
    expect(result.knownHosts).toBe(`${address} ${guests}\n`)
  }, 60_000)

  it("stops at another key, and leaves the pinned one", () => {
    const other = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther"
    const result = start(other)

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Check the guest's key against the job's")
    expect(result.knownHosts).toBe(`${address} ${other}\n`)
  }, 60_000)
})
