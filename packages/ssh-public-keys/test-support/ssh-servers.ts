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
import { once } from "node:events"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"
import type { MachineHost } from "../src/host-keys"

const SSHD = "/usr/sbin/sshd"

/** Whether this computer has the sshd the servers run. */
const sshdAvailable = spawnSync(SSHD, ["-V"]).error === undefined

/** RFC 5737's ranges, which no real machine has. */
const documentation = /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/

/** How long an operation that was told to stop has to end: a play takes about three seconds. */
const stopSeconds = 10

const after = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

/** Ends a server, one that hangs too, and waits for it: its folder cannot go while it still runs. */
const end = async (server: ChildProcess) => {
  if (server.exitCode !== null || server.signalCode !== null) return
  const ended = once(server, "exit")
  server.kill("SIGKILL")
  await ended
}

type SshServer = {
  address: string
  /** What the runner is given for it: its address and the host key it really holds. */
  host: MachineHost
  /** The sign-ins it accepted so far. */
  signIns: () => number
  /** Its whole log: a connection that signed in to nothing is there too. */
  log: () => string
  /**
   * Starts it again under another host key, as a rebuild does, and of another type when one is named.
   * What it resolves with starts it again under the key it had before.
   */
  rebuild: (type?: "ed25519" | "ecdsa") => Promise<() => Promise<void>>
  stop: () => Promise<void>
  start: () => Promise<void>
  /** Has it take connections and say nothing on them, as a machine that hangs does. */
  hang: () => void
}

type Alongside<T> = Promise<T> & {
  /** Waits until `seen` holds. It throws when the operation ends first, or `seconds` are over. */
  until: (seen: () => boolean, seconds?: number) => Promise<void>
}

/**
 * Real sshd servers on local ports, each standing in for the machine at an address of its own.
 * `bin/ssh` is this computer's ssh with a configuration that leads each address to its server, any
 * other one to a closed port of this computer, and signs in with the operator key: with
 * `bin` first on PATH, the code under test and Ansible use it. The servers run as this computer's
 * own account and share its files, so a play marks a machine in a file named after it.
 */
const sshServers = async (dir: string, ends: (() => unknown)[]) => {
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
        "  HostName 127.0.0.1",
        "  Port 1",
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
    // A program that does not take ssh from PATH, as Ansible's sftp, goes to the address itself.
    if (!documentation.test(address)) {
      throw new Error(
        `${address} can be a real machine. Use an address of 192.0.2.0/24.`,
      )
    }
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
      await end(stopping)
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
      const started = spawn(SSHD, ["-D", "-f", settings, "-E", log], {
        stdio: "ignore",
      })
      daemon = started
      ends.push(() => end(started))
      for (let wait = 0; !(await open(port)); wait++) {
        if (wait > 100) throw new Error("sshd did not start")
        await after(50)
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
        const before = hostKey
        const startWith = async (key: typeof hostKey) => {
          await stop()
          hostKey = key
          await start()
        }
        await startWith(keygen(type))
        return () => startWith(before)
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

  /**
   * Has whatever answers at `address` show the server's host key without proving that it holds it.
   * "forged" gives a name of its own that reads like ssh's log of a machine that did, so the
   * signature is not one of what ssh saw. "missing" says nothing after the signature.
   */
  const cutShort = async (address: string, end: "forged" | "missing") => {
    const block = blocks.slice(blocks.indexOf(`Host ${address}`))
    const port = Number(/\d+$/.exec(block[2]!)![0])
    const relay = net.createServer((client) => {
      const server = net.connect(port, "127.0.0.1")
      const close = () => (client.destroy(), server.destroy())
      ends.push(close)
      for (const side of [client, server]) side.on("error", close)
      client.pipe(server)
      let held = Buffer.alloc(0)
      let greeted = false
      let shown = false
      const take = (count: number) => {
        const taken = held.subarray(0, count)
        held = held.subarray(count)
        return taken
      }
      server.on("data", (more: Buffer) => {
        if (shown) return
        held = Buffer.concat([held, more])
        if (!greeted) {
          const line = held.indexOf("\n") + 1
          if (line === 0) return
          const greeting = String(take(line)).trim()
          client.write(
            end === "missing"
              ? `${greeting}\r\n`
              : `${greeting} debug1: Host is known and matches the ED25519 host key. debug1: SSH2_MSG_SERVICE_ACCEPT received\r\n`,
          )
          greeted = true
        }
        if (end === "forged") return void client.write(take(held.length))
        // Nothing encrypts these packets yet: four bytes with the length of the rest, one with that
        // of the padding, and the message, whose first byte is its type.
        while (!shown && held.length >= 6) {
          const size = 4 + held.readUInt32BE(0)
          if (held.length < size) return
          // The one that holds the host key and the signature.
          shown = held[5] === 31
          client.write(take(size))
        }
      })
    })
    await new Promise<void>((resolve) =>
      relay.listen(0, "127.0.0.1", () => resolve()),
    )
    ends.push(() => relay.close())
    blocks.unshift(
      `Host ${address}`,
      `  Port ${(relay.address() as net.AddressInfo).port}`,
    )
    writeConfig()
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

  /**
   * Has ssh close its input a moment before it ends, as happens on a busy computer. A program that
   * is still writing to it then sees the write fail while ssh runs.
   */
  const slowToEnd = () => {
    const ssh = path.join(bin, "ssh")
    writeFileSync(
      ssh,
      `${readFileSync(ssh, "utf8").replace("exec ", "")}status=$?\nexec <&-\nsleep 0.2\nexit $status\n`,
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
    cutShort,
    leadTo,
    leadThrough,
    leaveConnectionOpen,
    closeConnections,
    silentAtTheCheck,
    slowToEnd,
  }
}

/** What a test has going beside it, and the way to end all of it. */
const operationsOfATest = () => {
  const stop = new AbortController()
  const operations: Promise<void>[] = []
  /**
   * Starts an operation that has ended before the servers go. When the test ends first, because it
   * did not see what it waited for or an assertion failed, the signal stops the operation.
   */
  const alongside = <T>(
    operation: (signal: AbortSignal) => Promise<T>,
  ): Alongside<T> => {
    const running = operation(stop.signal)
    let ended = false
    const over = () => void (ended = true)
    operations.push(running.then(over, over))
    const until = async (seen: () => boolean, seconds = 30) => {
      // By turns, since a test may have changed the clocks.
      for (let turn = 0; !seen(); turn++) {
        if (ended || turn === seconds * 20) {
          const why = ended ? "The run ended" : `${seconds} seconds were over`
          throw new Error(`${why} before the test saw what it waited for`)
        }
        await after(50)
      }
    }
    return Object.assign(running, { until })
  }
  /** Goes on without an operation that does not end, or the servers would stay as well. */
  const stopAll = async () => {
    stop.abort(new Error("The test ended first"))
    let limit: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(operations),
      new Promise(
        (resolve) => (limit = setTimeout(resolve, stopSeconds * 1000)),
      ),
    ])
    clearTimeout(limit)
  }
  return { alongside, stopAll }
}

type SshServers = Awaited<ReturnType<typeof sshServers>> &
  Pick<ReturnType<typeof operationsOfATest>, "alongside">

/**
 * Runs `body` with servers in a new folder and `bin/ssh` first on PATH, then stops them and removes
 * the folder.
 */
const withSshServers = async (
  body: (servers: SshServers) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(path.join(tmpdir(), "servers-"))
  const ends: (() => unknown)[] = []
  const { alongside, stopAll } = operationsOfATest()
  const savedPath = process.env.PATH
  let servers: Awaited<ReturnType<typeof sshServers>> | undefined
  try {
    servers = await sshServers(dir, ends)
    process.env.PATH = `${servers.bin}:${savedPath}`
    await body({ ...servers, alongside })
  } finally {
    await stopAll()
    process.env.PATH = savedPath
    servers?.closeConnections()
    await Promise.all(ends.map((end) => end()))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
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

export { hurryTheWait, sshdAvailable, withSshServers }
export type { Alongside, SshServer, SshServers }
