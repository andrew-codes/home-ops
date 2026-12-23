import { pinPresentedKey, probeSshLogin, withSshPublicKeyIdentities } from "../index"
import { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, symlinkSync } from "node:fs"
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
      // An impostor of another key type: no record of the pinned type conflicts with it, so only
      // an outside vouch (KnownHostsCommand) could make it trusted.
      execFileSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-C", "hostR", "-f", join(dir, "hostR")])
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
      // The configuration also vouches for the RSA impostor's key through KnownHostsCommand and lets the
      // server add keys; a pinned reconnect must not honour either.
      const keyOfA = readFileSync(join(dir, "hostR.pub"), "utf8").trim().split(" ")
      writeFileSync(join(dir, "vouched"), `[127.0.0.1]:${port} ${keyOfA[0]} ${keyOfA[1]}\n`)
      writeFileSync(config, `Host *\n  KnownHostsCommand /bin/cat ${join(dir, "vouched")}\n  UpdateHostKeys yes\n  StrictHostKeyChecking no\n  Port ${port}\n  User ${userInfo().username}\n  IdentityAgent ${socket}\n`)
      const wrapper = join(dir, "ssh-wrapper")
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ssh -F ${config} "$@"\n`,
        { mode: 0o755 },
      )
      const destination = `${userInfo().username}@127.0.0.1`
      const operatorKey = readFileSync(join(dir, "operator.pub"), "utf8").trim()
      const knownHostsFile = join(dir, "trust", "known_hosts")
      // What Ansible does after the deploy's master: a new ssh process with the returned common arguments.
      // Asynchronous, because the key agent lives in this process and must answer while ssh runs.
      const reconnect = (args: string) =>
        new Promise<{ status: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            wrapper,
            [...args.replace(/-o ControlPath=\S+/, "").split(/\s+/).filter(Boolean), "-o", "ControlPath=none", "-o", "BatchMode=yes", destination, "true"],
            { stdio: ["ignore", "ignore", "pipe"] },
          )
          let stderr = ""
          child.stderr.on("data", (chunk) => (stderr += String(chunk)))
          child.on("close", (status) => resolve({ status, stderr }))
        })
      const deploy = () =>
        withSshPublicKeyIdentities(
          [operatorKey],
          "publickey",
          async (select) => {
            const identity = await select((args) =>
              probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true, knownHostsFile }),
            )
            const again = await reconnect(identity.sshCommonArgs)
            return { found: identity.found, args: identity.sshCommonArgs, reconnected: again.status === 0, reconnectLog: again.stderr }
          },
          { destination, sshCommand: wrapper, strictHostKeys: true, knownHostsFile, port },
        )

      const first = await startDaemon("hostA")
      const afterFirst = await deploy()
      expect(afterFirst.found).toBe(true)
      expect(afterFirst.args).toContain("StrictHostKeyChecking=yes")
      expect(afterFirst.args).not.toContain("accept-new")
      expect(afterFirst.reconnectLog).toBe("")
      expect(afterFirst.reconnected).toBe(true)
      expect(readFileSync(knownHostsFile, "utf8")).toContain("ssh-ed25519")

      first.kill()
      await new Promise((resolve) => first.once("close", resolve))
      const second = await startDaemon("hostB")
      const afterSwap = await deploy()
      expect(afterSwap.found).toBe(false)
      expect(afterSwap.reconnected).toBe(false)
      expect(afterSwap.reconnectLog).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED")

      // A fresh connection after the first one is held to the key that connection verified, even
      // when the shared store later holds nothing and the client's own settings trust every host.
      const freshStore = join(dir, "trust", "fresh_known_hosts")
      const impostor = await withSshPublicKeyIdentities(
        [operatorKey],
        "publickey",
        async (select) => {
          const identity = await select((args) =>
            probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true, knownHostsFile: freshStore }),
          )
          const same = await reconnect(identity.sshCommonArgs)
          second.kill()
          await new Promise((resolve) => second.once("close", resolve))
          writeFileSync(freshStore, "")
          await startDaemon("hostR")
          const other = await reconnect(identity.sshCommonArgs)
          return { same: same.status, other: other.status, log: other.stderr }
        },
        { destination, sshCommand: wrapper, strictHostKeys: true, knownHostsFile: freshStore, port },
      )
      expect(impostor.same).toBe(0)
      expect(impostor.other).not.toBe(0)
      expect(impostor.log).toContain("Host key verification failed")

      // The deploy's port is the one every connection uses, whatever the configuration names: a
      // different port is a different endpoint and finds no sshd.
      const elsewhere = await withSshPublicKeyIdentities(
        [operatorKey],
        "publickey",
        async (select) => {
          const identity = await select((args) =>
            probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true, knownHostsFile }),
          )
          return identity
        },
        { destination, sshCommand: wrapper, strictHostKeys: true, knownHostsFile, port: port + 1 },
      )
      expect(elsewhere.found).toBe(false)
      expect(elsewhere.sshCommonArgs).toContain(`Port=${port + 1}`)

      // A record of another key under the same name never stands in for the key just presented.
      const recorded = join(dir, "recorded_known_hosts")
      const keyA = readFileSync(join(dir, "hostA.pub"), "utf8").trim().split(" ")
      writeFileSync(recorded, `127.0.0.1 ${keyA[0]} ${keyA[1]}\n`)
      const fingerprintOf = (name: string) =>
        execFileSync("ssh-keygen", ["-lf", join(dir, `${name}.pub`)], { encoding: "utf8" }).split(" ")[1]
      const pinFile = join(dir, "pin")
      expect(await pinPresentedKey(recorded, "127.0.0.1", fingerprintOf("hostA"), pinFile)).toBe(true)
      expect(readFileSync(pinFile, "utf8")).toContain(keyA[1])
      expect(await pinPresentedKey(recorded, "127.0.0.1", fingerprintOf("hostB"), join(dir, "pin-b"))).toBe(false)

      // A store that cannot be written stops the deploy before any connection is made.
      const locked = join(dir, "locked")
      mkdirSync(locked, { mode: 0o500 })
      chmodSync(locked, 0o500)
      await expect(
        withSshPublicKeyIdentities([operatorKey], "publickey", async () => "connected", {
          destination,
          sshCommand: wrapper,
          strictHostKeys: true,
          knownHostsFile: join(locked, "known_hosts"),
        }),
      ).rejects.toThrow(/cannot be written/)

      // A store that takes writes but keeps nothing records no key, so no password may follow.
      const sink = join(dir, "sink")
      symlinkSync("/dev/null", sink)
      await expect(
        withSshPublicKeyIdentities([operatorKey], "publickey", async (select) => {
          await select((args) => probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true, knownHostsFile: sink }))
          return "connected"
        }, { destination, sshCommand: wrapper, strictHostKeys: true, knownHostsFile: sink }),
      ).rejects.toThrow(/not recorded/)
    } finally {
      daemons.forEach((daemon) => daemon.kill())
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  60_000,
)
