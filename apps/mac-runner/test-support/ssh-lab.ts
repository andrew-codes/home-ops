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
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import path from "node:path"

const SSHD = "/usr/sbin/sshd"

/** Whether this computer has the sshd the lab runs. */
const sshdAvailable = spawnSync(SSHD, ["-V"]).error === undefined

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

/**
 * A real sshd on a free local port, standing in for the Mac, whose host keys a test picks; it
 * takes only the operator key, for this computer's own account, which `me` names. An ssh-agent
 * holds the operator key. `bin/ssh` is an ssh that reads a user configuration the test writes:
 * with `bin` first on PATH, the deploy and Ansible use it.
 */
const sshLab = async (dir: string, processes: ChildProcess[]) => {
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
        ...hostKeys.map((hostKey) => `HostKey "${path.join(dir, hostKey)}"`),
        `AuthorizedKeysFile "${path.join(dir, "auth")}"`,
        "PasswordAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `PidFile "${path.join(dir, `pid-${hostKeys.join("-")}`)}"`,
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
  /**
   * Gives `bin/ssh` the user configuration `settings` for every host, and runs the shell text
   * `before` ahead of ssh itself.
   */
  const configure = (settings: string[], before = "") => {
    const config = path.join(dir, "config")
    writeFileSync(
      config,
      [
        "Host *",
        ...[...settings, `User ${me}`, `IdentityAgent "${socket}"`].map(
          (line) => `  ${line}`,
        ),
        "",
      ].join("\n"),
    )
    writeFileSync(
      wrapper,
      `#!/bin/sh\n${before}\nexec '${ssh}' -F '${config}' "$@"\n`,
      { mode: 0o755 },
    )
  }
  configure([])
  const records = (file: string) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
  return {
    dir,
    keygen,
    publicKey,
    port,
    me,
    bin,
    wrapper,
    startDaemon,
    configure,
    records,
  }
}

type SshLab = Awaited<ReturnType<typeof sshLab>>

/**
 * Runs `body` with a lab in a new folder under `prefix` and `bin/ssh` first on PATH, then stops the
 * lab's processes and removes the folder.
 */
const withSshLab = async (
  prefix: string,
  body: (lab: SshLab) => Promise<void>,
) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  const processes: ChildProcess[] = []
  const savedPath = process.env.PATH
  try {
    const lab = await sshLab(dir, processes)
    process.env.PATH = `${lab.bin}:${savedPath}`
    await body(lab)
  } finally {
    process.env.PATH = savedPath
    processes.forEach((child) => child.kill())
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export { sshdAvailable, withSshLab }
export type { SshLab }
