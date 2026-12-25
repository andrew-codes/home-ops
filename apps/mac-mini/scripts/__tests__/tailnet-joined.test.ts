import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { tailnetJoined, type Host } from "../host"

// Intent: the approved plan (HOO-981, spec item 3): the auth key is read from 1Password only while the Mac
// is not on the tailnet, so the deploy first asks the Mac, over its own connection, whether it is joined.
// Any reading other than "Running" is not joined, and a status that is not JSON stops the deploy. The
// connection is a stand-in ssh that prints what the Mac printed.
const host: Host = {
  ip: "192.168.1.20",
  username: "andrew",
  hostVars: {
    ansible_ssh_common_args: "-o ProxyCommand=none -o IdentityFile=/keys/id",
    ansible_port: 22,
  },
  secretVars: {},
}

const withSsh = async (script: string, use: (ssh: string) => Promise<void>) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tailnet-joined-test-"))
  try {
    const ssh = path.join(dir, "ssh")
    writeFileSync(ssh, `#!/bin/bash\n${script}\n`)
    chmodSync(ssh, 0o755)
    await use(ssh)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("whether the Mac is on the tailnet", () => {
  it("reads a running tailnet as joined", async () => {
    await withSsh(`echo '{"BackendState": "Running"}'`, async (ssh) => {
      await expect(tailnetJoined(host, ssh)).resolves.toBe(true)
    })
  })

  it("reads a Mac that is not on the tailnet, or whose daemon is not installed yet, as not joined", async () => {
    await withSsh(`echo '{"BackendState": "NeedsLogin"}'`, async (ssh) => {
      await expect(tailnetJoined(host, ssh)).resolves.toBe(false)
    })
    await withSsh(`echo '{"BackendState": "Stopped"}'`, async (ssh) => {
      await expect(tailnetJoined(host, ssh)).resolves.toBe(false)
    })
    await withSsh(`echo "no such file" >&2; exit 127`, async (ssh) => {
      await expect(tailnetJoined(host, ssh)).resolves.toBe(false)
    })
  })

  it("stops the deploy when the status is not JSON", async () => {
    await withSsh(`echo "Tailscale is stopped."`, async (ssh) => {
      await expect(tailnetJoined(host, ssh)).rejects.toThrow(
        /not readable JSON/,
      )
    })
  })
})
