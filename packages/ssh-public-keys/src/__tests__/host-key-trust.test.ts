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


/**
 * A real sshd on a free local port whose host keys a test picks, an ssh-agent holding the operator
 * key, and a wrapper that runs ssh under a user configuration the test writes.
 */
const lab = async (dir: string, daemons: ChildProcess[]) => {
  const keygen = (name: string, type = "ed25519") =>
    execFileSync("ssh-keygen", ["-q", "-t", type, ...(type === "rsa" ? ["-b", "2048"] : []), "-N", "", "-C", name, "-f", join(dir, name)])
  keygen("operator")
  writeFileSync(join(dir, "auth"), readFileSync(join(dir, "operator.pub")))
  const port = await freePort()
  const startDaemon = async (...hostKeys: string[]) => {
    const name = hostKeys.join("-")
    writeFileSync(
      join(dir, `sshd-${name}`),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        ...hostKeys.map((hostKey) => `HostKey ${join(dir, hostKey)}`),
        `AuthorizedKeysFile ${join(dir, "auth")}`,
        "PasswordAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `PidFile ${join(dir, `pid-${name}`)}`,
        "",
      ].join("\n"),
    )
    const daemon = spawn(SSHD, ["-D", "-e", "-f", join(dir, `sshd-${name}`)], { stdio: "ignore" })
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
  const stopDaemon = async (daemon: ChildProcess) => {
    daemon.kill()
    await new Promise((resolve) => daemon.once("close", resolve))
  }
  const socket = join(dir, "agent.sock")
  const agentProcess = spawn("ssh-agent", ["-D", "-a", socket], { stdio: "ignore" })
  daemons.push(agentProcess)
  for (let wait = 0; !existsSync(socket); wait++) {
    if (wait > 100) throw new Error("ssh-agent did not create its socket")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  execFileSync("ssh-add", [join(dir, "operator")], { env: { ...process.env, SSH_AUTH_SOCK: socket }, stdio: "ignore" })
  /** An ssh that reads `settings` as the user's configuration, after the lines that reach the lab. */
  const sshWith = (settings: string[]) => {
    const config = join(dir, "config")
    writeFileSync(
      config,
      ["Host *", ...settings, `Port ${port}`, `User ${userInfo().username}`, `IdentityAgent ${socket}`, ""].map((line, index) => (index === 0 ? line : `  ${line}`)).join("\n"),
    )
    const wrapper = join(dir, "ssh-wrapper")
    writeFileSync(wrapper, `#!/bin/sh\nexec ssh -F ${config} "$@"\n`, { mode: 0o755 })
    return wrapper
  }
  const destination = `${userInfo().username}@127.0.0.1`
  const operatorKey = readFileSync(join(dir, "operator.pub"), "utf8").trim()
  // What Ansible does after the deploy's master: a new ssh process with the returned common arguments.
  // Asynchronous, because the key agent lives in this process and must answer while ssh runs.
  const reconnect = (wrapper: string, args: string) =>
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
  /** The deploy's connections as the Mac runner makes them: probe, shared connection, one reconnect. */
  const deploy = (wrapper: string, knownHostsFile: string, deployPort = port) =>
    withSshPublicKeyIdentities(
      [operatorKey],
      "publickey",
      async (select) => {
        const identity = await select((args) =>
          probeSshLogin(destination, args, { sshCommand: wrapper, strictHostKeys: true, knownHostsFile }),
        )
        const again = await reconnect(wrapper, identity.sshCommonArgs)
        return { found: identity.found, args: identity.sshCommonArgs, reconnected: again.status === 0, reconnectLog: again.stderr }
      },
      { destination, sshCommand: wrapper, strictHostKeys: true, knownHostsFile, port: deployPort },
    )
  return { keygen, port, startDaemon, stopDaemon, sshWith, destination, operatorKey, reconnect, deploy }
}

;(available ? test : test.skip)(
  "a strict deploy remembers a host, then refuses the same address with another host key",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-key-trust-"))
    const daemons: ChildProcess[] = []
    try {
      const { keygen, port, startDaemon, stopDaemon, sshWith, destination, operatorKey, reconnect, deploy: deployWith } = await lab(dir, daemons)
      ;["hostA", "hostB"].forEach((name) => keygen(name))
      // An impostor of another key type: no record of the pinned type conflicts with it, so only
      // an outside vouch (KnownHostsCommand) could make it trusted.
      keygen("hostR", "rsa")
      // The user's configuration trusts every host, as many do; the strict deploy must not inherit that.
      // The configuration also vouches for the RSA impostor's key through KnownHostsCommand and lets the
      // server add keys; a pinned reconnect must not honour either.
      const impostorKey = readFileSync(join(dir, "hostR.pub"), "utf8").trim().split(" ")
      writeFileSync(join(dir, "vouched"), `[127.0.0.1]:${port} ${impostorKey[0]} ${impostorKey[1]}\n`)
      const wrapper = sshWith([`KnownHostsCommand /bin/cat ${join(dir, "vouched")}`, "UpdateHostKeys yes", "StrictHostKeyChecking no"])
      const knownHostsFile = join(dir, "trust", "known_hosts")
      const deploy = () => deployWith(wrapper, knownHostsFile)

      const first = await startDaemon("hostA")
      const afterFirst = await deploy()
      expect(afterFirst.found).toBe(true)
      expect(afterFirst.args).toContain("StrictHostKeyChecking=yes")
      expect(afterFirst.args).not.toContain("accept-new")
      expect(afterFirst.reconnectLog).toBe("")
      expect(afterFirst.reconnected).toBe(true)
      expect(readFileSync(knownHostsFile, "utf8")).toContain("ssh-ed25519")

      await stopDaemon(first)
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
          const same = await reconnect(wrapper, identity.sshCommonArgs)
          await stopDaemon(second)
          writeFileSync(freshStore, "")
          await startDaemon("hostR")
          const other = await reconnect(wrapper, identity.sshCommonArgs)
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

// Intent: the review of the Mac runner deploy: the probe, the shared connection and Ansible's
// reconnects use one endpoint and the named store alone, so the store keeps the first key the
// host showed, under the name the deploy looks it up by, whatever the user's configuration says.
;(available ? test : test.skip)(
  "a strict deploy keeps only the first host key it saw, under the endpoint's own name",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "host-key-first-"))
    const daemons: ChildProcess[] = []
    try {
      const { keygen, port, startDaemon, sshWith, deploy } = await lab(dir, daemons)
      // A host with two keys, so a server allowed to update the client's store would add the second.
      keygen("hostA")
      keygen("hostA2", "ecdsa")
      keygen("hostB")
      // Another store that holds a different key for this very endpoint: if it were consulted, the
      // host's real key would read as changed and the deploy would stop.
      const otherKey = readFileSync(join(dir, "hostB.pub"), "utf8").trim().split(" ")
      const globalStore = join(dir, "global_known_hosts")
      writeFileSync(globalStore, `[127.0.0.1]:${port} ${otherKey[0]} ${otherKey[1]}\n`)
      const wrapper = sshWith([
        "UpdateHostKeys yes",
        "HostKeyAlias somewhere-else",
        `GlobalKnownHostsFile ${globalStore}`,
        "CheckHostIP yes",
        "StrictHostKeyChecking no",
      ])
      const knownHostsFile = join(dir, "trust", "known_hosts")
      await startDaemon("hostA", "hostA2")

      // The second deploy meets a host it already knows, which is when ssh would learn its other keys.
      for (const round of [1, 2]) {
        const result = await deploy(wrapper, knownHostsFile)
        expect({ round, found: result.found, reconnected: result.reconnected, log: result.reconnectLog }).toEqual({
          round,
          found: true,
          reconnected: true,
          log: "",
        })
      }

      const records = readFileSync(knownHostsFile, "utf8").split("\n").filter((line) => line.trim() !== "")
      const firstKey = readFileSync(join(dir, "hostA.pub"), "utf8").trim().split(" ")
      expect(records).toEqual([`[127.0.0.1]:${port} ${firstKey[0]} ${firstKey[1]}`])
    } finally {
      daemons.forEach((daemon) => daemon.kill())
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  60_000,
)
