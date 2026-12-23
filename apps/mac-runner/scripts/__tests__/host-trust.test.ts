import {
  ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import { connectHost } from "../host"
import { trustArgs } from "../host-trust"
import { runPlaybook } from "../playbook"

const SSHD = "/usr/sbin/sshd"
// runPlaybook reads its secrets from a pipe only on macOS.
const available =
  process.platform === "darwin" &&
  spawnSync(SSHD, ["-V"]).error === undefined &&
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

/**
 * A real sshd on a free local port, standing in for the Mac at 127.0.0.1, whose host keys a test
 * picks; an ssh-agent with the operator key; and, first on PATH, an ssh that reads a user
 * configuration the test writes. `connect` is the deploy's own connection (host.ts, with the lab's
 * port in place of 22): remember the key, the probe and the shared connection, then a fresh
 * reconnect with the deploy's options (what Ansible runs once the shared connection is gone) and
 * a play over them.
 */
const lab = async (dir: string, processes: ChildProcess[]) => {
  const keygen = (name: string, type = "ed25519") =>
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      type,
      ...(type === "rsa" ? ["-b", "3072"] : []),
      "-N",
      "",
      "-C",
      name,
      "-f",
      path.join(dir, name),
    ])
  const publicKey = (name: string) =>
    readFileSync(path.join(dir, `${name}.pub`), "utf8")
      .trim()
      .split(" ")
      .slice(0, 2)
      .join(" ")
  keygen("operator")
  writeFileSync(
    path.join(dir, "auth"),
    readFileSync(path.join(dir, "operator.pub")),
  )
  const port = await freePort()
  let daemon: ChildProcess | undefined
  const startDaemon = async (...hostKeys: string[]) => {
    if (daemon) {
      const stopping = daemon
      stopping.kill()
      await new Promise((resolve) => stopping.once("close", resolve))
    }
    const config = path.join(dir, `sshd-${hostKeys.join("-")}`)
    writeFileSync(
      config,
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        ...hostKeys.map((hostKey) => `HostKey ${path.join(dir, hostKey)}`),
        `AuthorizedKeysFile ${path.join(dir, "auth")}`,
        "PasswordAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `PidFile ${path.join(dir, `pid-${hostKeys.join("-")}`)}`,
        "",
      ].join("\n"),
    )
    daemon = spawn(SSHD, ["-D", "-e", "-f", config], { stdio: "ignore" })
    processes.push(daemon)
    for (let wait = 0; wait < 100; wait++) {
      const open = await new Promise<boolean>((resolve) => {
        const probe = net.connect(port, "127.0.0.1")
        probe.on("connect", () => (probe.destroy(), resolve(true)))
        probe.on("error", () => resolve(false))
      })
      if (open) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("sshd did not start")
  }
  const socket = path.join(dir, "agent.sock")
  processes.push(spawn("ssh-agent", ["-D", "-a", socket], { stdio: "ignore" }))
  for (let wait = 0; !existsSync(socket); wait++) {
    if (wait > 100) throw new Error("ssh-agent did not create its socket")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  execFileSync("ssh-add", [path.join(dir, "operator")], {
    env: { ...process.env, SSH_AUTH_SOCK: socket },
    stdio: "ignore",
  })
  const me = userInfo().username
  const ssh = execFileSync("/usr/bin/which", ["ssh"], {
    encoding: "utf8",
  }).trim()
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  const wrapper = path.join(bin, "ssh")
  /** Gives the ssh first on PATH the user configuration `settings` for every host. */
  const configure = (settings: string[]) => {
    const config = path.join(dir, "config")
    writeFileSync(
      config,
      [
        "Host *",
        ...[...settings, `User ${me}`, `IdentityAgent ${socket}`].map(
          (line) => `  ${line}`,
        ),
        "",
      ].join("\n"),
    )
    writeFileSync(wrapper, `#!/bin/sh\nexec '${ssh}' -F '${config}' "$@"\n`, {
      mode: 0o755,
    })
  }
  configure([])
  const destination = `${me}@127.0.0.1`
  const play = path.join(dir, "play.yml")
  writeFileSync(
    play,
    [
      "- hosts: all",
      "  gather_facts: false",
      "  tasks:",
      "    - ansible.builtin.raw: 'true'",
      "",
    ].join("\n"),
  )
  const reconnect = (args: string) =>
    new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        wrapper,
        [
          ...args
            .replace(/-o ControlPath=\S+/, "")
            .split(/\s+/)
            .filter(Boolean),
          "-o",
          "ControlPath=none",
          "-o",
          "BatchMode=yes",
          destination,
          "true",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      )
      let stderr = ""
      child.stderr.on("data", (chunk) => (stderr += String(chunk)))
      child.on("close", (status) => resolve({ status, stderr }))
    })
  const keys = [readFileSync(path.join(dir, "operator.pub"), "utf8").trim()]
  const connect = (knownHostsFile: string) =>
    connectHost(
      { ip: "127.0.0.1", port, username: me, keys, knownHostsFile },
      async (host) => {
        const again = await reconnect(host.hostVars.ansible_ssh_common_args)
        await runPlaybook(play, host.ip, host.hostVars, host.secretVars)
        return { reconnected: again.status === 0, log: again.stderr }
      },
    )
  /** A fresh connection with only the deploy's host key options, as a later one after the first. */
  const later = (knownHostsFile: string) =>
    reconnect(trustArgs("127.0.0.1", port, knownHostsFile).join(" "))
  const records = (file: string) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
  return {
    dir,
    keygen,
    publicKey,
    port,
    startDaemon,
    configure,
    connect,
    later,
    records,
  }
}

/** Runs `body` with the lab's ssh first on PATH, where the deploy and Ansible look for ssh. */
const withLab = async (
  prefix: string,
  body: (theLab: Awaited<ReturnType<typeof lab>>) => Promise<void>,
) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  const processes: ChildProcess[] = []
  const savedPath = process.env.PATH
  try {
    const theLab = await lab(dir, processes)
    process.env.PATH = `${path.join(dir, "bin")}:${savedPath}`
    await body(theLab)
  } finally {
    process.env.PATH = savedPath
    processes.forEach((child) => child.kill())
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

jest.setTimeout(120_000)

// Intent: the captain's choice on the review of the Mac mini deploy, "Bind trust to the Mac address
// and keep jump routes": the deploy sends the admin password over SSH, so every connection (the
// probe, the shared one and Ansible's) is held to the first key the Mac's address showed, kept in
// that address's own file, however the computer's ssh configuration redirects, trusts or vouches.
;(available ? test : test.skip)(
  "every connection is held to the first host key the Mac's address showed",
  () =>
    withLab(
      "mac-runner-trust-",
      async ({
        dir,
        keygen,
        publicKey,
        port,
        startDaemon,
        configure,
        connect,
        later,
        records,
      }) => {
        keygen("hostA")
        keygen("hostA2", "ecdsa")
        keygen("hostB")
        keygen("hostR", "rsa")
        // Other stores that name this endpoint with another key: consulted, they would make the real
        // key read as changed; trusted, they would let an impostor in.
        for (const store of ["user_known_hosts", "global_known_hosts"]) {
          writeFileSync(
            path.join(dir, store),
            `127.0.0.1 ${publicKey("hostB")}\n[127.0.0.1]:${port} ${publicKey("hostB")}\n`,
          )
        }
        writeFileSync(
          path.join(dir, "vouched"),
          `127.0.0.1 ${publicKey("hostR")}\n[127.0.0.1]:${port} ${publicKey("hostR")}\n`,
        )
        configure([
          // An address with no sshd and a port with none: a connection that followed them would fail.
          "HostName 127.0.0.2",
          "Port 1",
          "HostKeyAlias somewhere-else",
          `UserKnownHostsFile ${path.join(dir, "user_known_hosts")}`,
          `GlobalKnownHostsFile ${path.join(dir, "global_known_hosts")}`,
          `KnownHostsCommand /bin/cat ${path.join(dir, "vouched")}`,
          "StrictHostKeyChecking no",
          "UpdateHostKeys yes",
          "CheckHostIP yes",
        ])
        const file = path.join(dir, "trust", "mac-runner-127.0.0.1.known_hosts")

        // A host with two keys: the second deploy, which meets a host it knows, is when ssh would add the other.
        await startDaemon("hostA", "hostA2")
        for (const round of [1, 2]) {
          expect({ round, ...(await connect(file)) }).toEqual({
            round,
            reconnected: true,
            log: "",
          })
        }
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])

        // The same address with another key of the same type, then with a key of another type,
        // vouched for by the configuration's command.
        for (const impostor of ["hostB", "hostR"]) {
          await startDaemon(impostor)
          await expect(connect(file)).rejects.toThrow(
            /rejects every key in the operator list/,
          )
          const again = await later(file)
          expect({ impostor, status: again.status === 0 }).toEqual({
            impostor,
            status: false,
          })
          expect(again.stderr).toContain("Host key verification failed")
        }
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])

        // Only the first sight learns a key: a later connection meets a file that lost its record and
        // refuses the host instead of learning it again.
        writeFileSync(file, "")
        const unknown = await later(file)
        expect(unknown.status).not.toBe(0)
        expect(unknown.stderr).toContain("Host key verification failed")
        expect(records(file)).toEqual([])
      },
    ),
)

// Intent: the same choice: a jump host or proxy the computer's configuration gives the Mac's
// address still carries every connection, held to the same trust.
;(available ? test : test.skip)(
  "the route the configuration gives the Mac's address still carries the deploy",
  () =>
    withLab(
      "mac-runner-route-",
      async ({
        dir,
        keygen,
        publicKey,
        startDaemon,
        configure,
        connect,
        records,
      }) => {
        keygen("hostA")
        const routed = path.join(dir, "routed")
        configure([
          `ProxyCommand /bin/sh -c 'echo %h:%p >> ${routed}; exec /usr/bin/nc %h %p'`,
        ])
        const file = path.join(dir, "trust", "mac-runner-127.0.0.1.known_hosts")
        await startDaemon("hostA")

        expect(await connect(file)).toEqual({ reconnected: true, log: "" })
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])
        // Every connection went through the proxy, to the address the deploy names.
        const hops = readFileSync(routed, "utf8").trim().split("\n")
        expect(hops.length).toBeGreaterThanOrEqual(4)
        expect(new Set(hops).size).toBe(1)
        expect(hops[0]).toMatch(/^127\.0\.0\.1:\d+$/)
      },
    ),
)

// Intent: the same choice: a Mac whose key could not be kept gets no login, so no password follows.
;(available ? test : test.skip)(
  "a known hosts file that keeps nothing stops the deploy before any login",
  () =>
    withLab(
      "mac-runner-sink-",
      async ({ dir, keygen, startDaemon, connect }) => {
        keygen("hostA")
        await startDaemon("hostA")
        const sink = path.join(dir, "sink")
        symlinkSync("/dev/null", sink)
        await expect(connect(sink)).rejects.toThrow(
          /holds no host key for 127\.0\.0\.1/,
        )
      },
    ),
)
