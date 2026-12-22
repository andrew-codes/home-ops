import { probeSshLogin, withSshPublicKeyIdentities } from "../index"
import { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"

// Intent: a deploy that sends the admin password over SSH must refuse a host whose key changed
// (BACK-33's wipe workflow: the old key is forgotten by hand), even under a user configuration that
// trusts every host, and in the arguments Ansible reconnects with. Real ssh against a real sshd.
const SSHD = "/usr/sbin/sshd"
const available =
  spawnSync(SSHD, ["-V"]).error === undefined && spawnSync("ssh-keygen", ["-?"]).error === undefined

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

;(available ? test : test.skip)(
  "a strict deploy remembers a host, then refuses the same address with another host key",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-key-trust-"))
    const daemons: ChildProcess[] = []
    try {
      const keygen = (name: string) =>
        execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", join(dir, name)])
      ;["operator", "hostA", "hostB"].forEach(keygen)
      writeFileSync(join(dir, "auth"), readFileSync(join(dir, "operator.pub")))
      const port = await freePort()
      const startDaemon = async (hostKey: string) => {
        writeFileSync(
          join(dir, `sshd-${hostKey}`),
          [
            `Port ${port}`,
            "ListenAddress 127.0.0.1",
            `HostKey ${join(dir, hostKey)}`,
            `AuthorizedKeysFile ${join(dir, "auth")}`,
            "PasswordAuthentication no",
            "UsePAM no",
            "StrictModes no",
            `PidFile ${join(dir, `pid-${hostKey}`)}`,
            "",
          ].join("\n"),
        )
        const daemon = spawn(SSHD, ["-D", "-e", "-f", join(dir, `sshd-${hostKey}`)], { stdio: "ignore" })
        daemons.push(daemon)
        for (let wait = 0; wait < 100; wait++) {
          const open = await new Promise<boolean>((resolve) => {
            const probe = net.connect(port, "127.0.0.1")
            probe.on("connect", () => (probe.destroy(), resolve(true)))
            probe.on("error", () => resolve(false))
          })
          if (open) return daemon
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        throw new Error("sshd did not start")
      }
      const socket = join(dir, "agent.sock")
      const agentProcess = spawn("ssh-agent", ["-D", "-a", socket], { stdio: "ignore" })
      daemons.push(agentProcess)
      for (let wait = 0; !existsSync(socket); wait++) {
        if (wait > 100) throw new Error("ssh-agent did not create its socket")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      execFileSync("ssh-add", [join(dir, "operator")], { env: { ...process.env, SSH_AUTH_SOCK: socket }, stdio: "ignore" })
      // The user's configuration trusts every host, as many do; the strict deploy must not inherit that.
      const config = join(dir, "config")
      writeFileSync(config, `Host *\n  StrictHostKeyChecking no\n  Port ${port}\n  User ${userInfo().username}\n  IdentityAgent ${socket}\n`)
      const wrapper = join(dir, "ssh-wrapper")
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ssh -F ${config} -o UserKnownHostsFile=${join(dir, "known_hosts")} "$@"\n`,
        { mode: 0o755 },
      )
      const destination = `${userInfo().username}@127.0.0.1`
      const operatorKey = readFileSync(join(dir, "operator.pub"), "utf8").trim()
      const deploy = () =>
        withSshPublicKeyIdentities(
          [operatorKey],
          "publickey",
          async (select) => {
            const identity = await select((args) =>
              probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true }),
            )
            return { found: identity.found, args: identity.sshCommonArgs }
          },
          { destination, sshCommand: wrapper, strictHostKeys: true },
        )

      const first = await startDaemon("hostA")
      const afterFirst = await deploy()
      expect(afterFirst.found).toBe(true)
      expect(afterFirst.args.indexOf("StrictHostKeyChecking=accept-new")).toBeGreaterThan(-1)
      expect(readFileSync(join(dir, "known_hosts"), "utf8")).toContain("ssh-ed25519")

      first.kill()
      await new Promise((resolve) => first.once("close", resolve))
      await startDaemon("hostB")
      expect((await deploy()).found).toBe(false)
    } finally {
      daemons.forEach((daemon) => daemon.kill())
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  60_000,
)
