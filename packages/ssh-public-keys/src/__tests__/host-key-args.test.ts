import { probeSshLogin } from "../index"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Intent: a deploy that sends the admin password over SSH must refuse a host whose key changed
// (BACK-33), while the other computers' deploys keep ignoring host keys as before.
const argvOfProbe = async (strictHostKeys: boolean | undefined): Promise<string[]> => {
  const dir = mkdtempSync(join(tmpdir(), "host-key-args-"))
  try {
    const identity = join(dir, "operator")
    writeFileSync(
      `${identity}.pub`,
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOPERATORKEYONEXXXXXXXXXXXXXXXXXXXXXXXXXXXX operator\n",
    )
    const recorder = join(dir, "ssh")
    const record = join(dir, "argv")
    writeFileSync(recorder, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(record)}\nexit 255\n`)
    chmodSync(recorder, 0o755)
    await probeSshLogin("admin@192.0.2.10", `-o IdentityFile=${identity}`, {
      sshCommand: recorder,
      ...(strictHostKeys === undefined ? {} : { strictHostKeys }),
    })
    return readFileSync(record, "utf8").split("\n").filter(Boolean)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("the probe's host key options", () => {
  it("keeps trusting no host key by default", async () => {
    const argv = await argvOfProbe(undefined)
    expect(argv).toContain("StrictHostKeyChecking=no")
    expect(argv).toContain("UserKnownHostsFile=/dev/null")
  })

  it("remembers a new host and refuses a changed one when strict", async () => {
    const argv = await argvOfProbe(true)
    expect(argv).toContain("StrictHostKeyChecking=accept-new")
    expect(argv).not.toContain("StrictHostKeyChecking=no")
    expect(argv).not.toContain("UserKnownHostsFile=/dev/null")
  })
})
