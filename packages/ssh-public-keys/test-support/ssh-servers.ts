import { holdPort } from "@ha/configure-jest/src/hold-port"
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
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import type { MachineHost } from "../src/host-keys"

const SSHD = "/usr/sbin/sshd"

/** Whether this computer has the sshd the servers run. */
const sshdAvailable = spawnSync(SSHD, ["-V"]).error === undefined

/** Ends a server, one that hangs too: a stopped process takes the signal once it goes on. */
const end = (server: ChildProcess) => {
  server.kill()
  server.kill("SIGCONT")
}

type SshServer = {
  address: string
  /** What the runner is given for it: its address and the host key it really holds. */
  host: MachineHost
  /** The sign-ins it accepted so far. */
  signIns: () => number
  /** Its whole log: a connection that signed in to nothing is there too. */
  log: () => string
  /** Starts it again under another host key, as a rebuild does, and of another type when one is named. */
  rebuild: (type?: "ed25519" | "ecdsa") => Promise<void>
  stop: () => Promise<void>
  start: () => Promise<void>
  /** Has it take connections and say nothing on them, as a machine that hangs does. */
  hang: () => void
}

/**
 * Real sshd servers on local ports, each standing in for the machine at an address of its own
 * (RFC 5737's, so nothing real is ever reached). `bin/ssh` is this computer's ssh with a
 * configuration that leads each address to its server and signs in with the operator key: with
 * `bin` first on PATH, the code under test and Ansible use it. The servers run as this computer's
 * own account and share its files, so a play marks a machine in a file named after it.
 */
const sshServers = async (dir: string, processes: ChildProcess[]) => {
  const user = userInfo().username
  const realSsh = execFileSync("/usr/bin/which", ["ssh"], {
    encoding: "utf8",
  }).trim()
  let keys = 0
  const keygen = (type = "ed25519"): { file: string; publicKey: string } => {
    const file = path.join(dir, `key-${++keys}`)
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      type,
      "-N",
      "",
      "-C",
      "test",
      "-f",
      file,
    ])
    return {
      file,
      publicKey: readFileSync(`${file}.pub`, "utf8")
        .trim()
        .split(" ")
        .slice(0, 2)
        .join(" "),
    }
  }
  const operator = keygen()
  const authorized = path.join(dir, "authorized")
  writeFileSync(authorized, `${operator.publicKey}\n`)
  const config = path.join(dir, "config")
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  writeFileSync(
    path.join(bin, "ssh"),
    `#!/bin/sh\nexec '${realSsh}' -F '${config}' "$@"\n`,
    { mode: 0o755 },
  )
  const blocks: string[] = []
  // The account's own known hosts, which no run may read or change.
  const accountKnownHosts = path.join(dir, "account-known-hosts")
  writeFileSync(accountKnownHosts, "")
  // Empty until a connection is left open, so that no other test shares one.
  const shared: string[] = []
  const writeConfig = () =>
    writeFileSync(
      config,
      [
        ...blocks,
        "Host *",
        ...shared,
        `  User ${user}`,
        `  IdentityFile "${operator.file}"`,
        "  IdentityAgent none",
        `  UserKnownHostsFile "${accountKnownHosts}"`,
        "",
      ].join("\n"),
    )
  writeConfig()

  const open = (port: number) =>
    new Promise<boolean>((resolve) => {
      const probe = net.connect(port, "127.0.0.1")
      probe.on("connect", () => (probe.destroy(), resolve(true)))
      probe.on("error", () => resolve(false))
    })

  const serve = async (
    machine: string,
    address: string,
  ): Promise<SshServer> => {
    const port = await holdPort()
    blocks.push(
      `Host ${address}`,
      "  HostName 127.0.0.1",
      `  Port ${port}`,
      `  HostKeyAlias ${address}`,
    )
    writeConfig()
    const log = path.join(dir, `log-${address}`)
    let hostKey = keygen()
    let daemon: ChildProcess | undefined
    const stop = async () => {
      if (!daemon) return
      const stopping = daemon
      daemon = undefined
      end(stopping)
      await new Promise((resolve) => stopping.once("close", resolve))
    }
    const start = async () => {
      const settings = path.join(dir, `sshd-${address}`)
      writeFileSync(
        settings,
        [
          `Port ${port}`,
          "ListenAddress 127.0.0.1",
          `HostKey "${hostKey.file}"`,
          `AuthorizedKeysFile "${authorized}"`,
          "PasswordAuthentication no",
          "UsePAM no",
          "StrictModes no",
          `PidFile "${path.join(dir, `pid-${address}`)}"`,
          "",
        ].join("\n"),
      )
      daemon = spawn(SSHD, ["-D", "-f", settings, "-E", log], {
        stdio: "ignore",
      })
      processes.push(daemon)
      for (let wait = 0; !(await open(port)); wait++) {
        if (wait > 100) throw new Error("sshd did not start")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    await start()
    const readLog = () => (existsSync(log) ? readFileSync(log, "utf8") : "")
    return {
      address,
      get host() {
        return { machine, address, hostKey: hostKey.publicKey }
      },
      signIns: () => (readLog().match(/^Accepted /gm) ?? []).length,
      log: readLog,
      rebuild: async (type) => {
        await stop()
        hostKey = keygen(type)
        await start()
      },
      stop,
      start,
      hang: () => void daemon?.kill("SIGSTOP"),
    }
  }

  /** Has the account's settings reach `address` through the server `jump`, whose key the account knows. */
  const leadThrough = (address: string, jump: SshServer) => {
    blocks.unshift(`Host ${address}`, `  ProxyJump ${jump.address}`)
    writeConfig()
    writeFileSync(accountKnownHosts, `${jump.address} ${jump.host.hostKey}\n`)
  }

  /** Has the account's settings take `address` to another server, and look its host key up under that one's name. */
  const leadTo = (address: string, other: string) => {
    const [, ...settings] = blocks.slice(blocks.indexOf(`Host ${other}`))
    // At the front, since ssh keeps the first value it reads.
    blocks.unshift(`Host ${address}`, ...settings.slice(0, 3))
    writeConfig()
  }

  /**
   * Leaves a connection to `address` open that took whatever key answered, and has every later ssh
   * of the account use it, as a computer whose settings share connections does.
   */
  const leaveConnectionOpen = (address: string) => {
    if (shared.length === 0) {
      mkdirSync(path.join(dir, "shared"))
      // Named by the address alone: the operator's connection also answers for a call that signs in
      // as root, which the servers here have no login for.
      shared.push(`  ControlPath "${path.join(dir, "shared", "%n")}"`)
      writeConfig()
    }
    execFileSync(
      path.join(bin, "ssh"),
      [
        ...["-f", "-N", "-M", "-o", "ControlPersist=yes"],
        ...["-o", "StrictHostKeyChecking=no"],
        ...["-o", "UserKnownHostsFile=/dev/null", address],
      ],
      { stdio: "ignore" },
    )
  }

  /**
   * Makes the addresses that start with `network` look off to the host key check, and only to it: it
   * is the one ssh call that offers no credential.
   */
  const silentAtTheCheck = (network: string) => {
    const ssh = path.join(bin, "ssh")
    writeFileSync(
      ssh,
      readFileSync(ssh, "utf8").replace(
        "exec",
        `case "$*" in *PreferredAuthentications=none*${network}*) echo "Connection timed out" >&2; exit 255 ;; esac\nexec`,
      ),
    )
  }

  const closeConnections = () => {
    const folder = path.join(dir, "shared")
    if (!existsSync(folder)) return
    readdirSync(folder).forEach((name) =>
      spawnSync(realSsh, ["-S", path.join(folder, name), "-O", "exit", "x"]),
    )
  }
  return {
    dir,
    bin,
    user,
    realSsh,
    config,
    accountKnownHosts,
    serve,
    leadTo,
    leadThrough,
    leaveConnectionOpen,
    closeConnections,
    silentAtTheCheck,
  }
}

type SshServers = Awaited<ReturnType<typeof sshServers>>

/**
 * Runs `body` with servers in a new folder and `bin/ssh` first on PATH, then stops them and removes
 * the folder.
 */
const withSshServers = async (
  body: (servers: SshServers) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(path.join(tmpdir(), "servers-"))
  const processes: ChildProcess[] = []
  const savedPath = process.env.PATH
  let servers: SshServers | undefined
  try {
    servers = await sshServers(dir, processes)
    process.env.PATH = `${servers.bin}:${savedPath}`
    await body(servers)
  } finally {
    process.env.PATH = savedPath
    servers?.closeConnections()
    processes.forEach(end)
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

/**
 * Waits until `seen` holds while `running` goes on. It throws when that ends first or 30 seconds are
 * over, and only once `running` has ended, so that nothing is still at the servers when the test
 * takes them away. Each `running` of a test has to end by itself within the test's time.
 */
const whileRunning = async (
  running: Promise<unknown>,
  seen: () => boolean,
): Promise<void> => {
  let ended = false
  const end = running.then(
    () => void (ended = true),
    () => void (ended = true),
  )
  // By turns, since a test may have changed the clocks.
  for (let turn = 0; !seen(); turn++) {
    if (ended || turn === 600) {
      const why = ended ? "The run ended" : "30 seconds were over"
      await end
      throw new Error(`${why} before the test saw what it waited for`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** Runs the clock of the wait for a silent machine 60 times as fast. */
const hurryTheWait = () => {
  const now = performance.now.bind(performance)
  const start = now()
  jest
    .spyOn(performance, "now")
    .mockImplementation(() => start + (now() - start) * 60)
}

export { hurryTheWait, sshdAvailable, whileRunning, withSshServers }
export type { SshServer, SshServers }
