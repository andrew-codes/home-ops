import { probeSshLogin, withSshPublicKeyIdentities } from "../index"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir, userInfo } from "node:os"
import { join, relative } from "node:path"

// Intent: the captain's choices on HOO-5 (one key per fresh connection; keep the user's
// ssh setup and have deploys ignore other keys) and HOO-3's "preserve routing and
// host verification". Real ssh, ssh-agent and three unprivileged sshds: two targets
// behind one jump host that authorizes only the user's own key. The user's agent lists
// an unlisted authorized key first, their config names that key and a certificate for
// it for the targets, and one listed key exists only as a file the config names.
const SSHD = "/usr/sbin/sshd"
const available =
  spawnSync(SSHD, ["-V"]).error === undefined &&
  spawnSync("ssh-keygen", ["-?"]).error === undefined &&
  spawnSync("ssh-agent", ["-?"]).error === undefined

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

;(available ? test : test.skip)(
  "two listed keys each log in through the isolated transport, ignoring the configured unlisted key and keeping the jump host's host-key check",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "isolated-login-"))
    // Registered as each resource starts, so a failure while setting up stops what is already running.
    const cleanups: Array<() => void> = [
      () => rmSync(dir, { recursive: true, force: true }),
    ]
    try {
      const sh = (command: string, args: string[], env = {}) =>
        execFileSync(command, args, {
          encoding: "utf8",
          env: { ...process.env, ...env },
        })
      const key = (name: string): string => {
        sh("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-C",
          name,
          "-f",
          join(dir, name),
        ])
        return readFileSync(join(dir, `${name}.pub`), "utf8").trim()
      }
      const listed = ["k1", "k2", "k3"].map(key)
      const unlisted = key("kx")
      for (const host of ["hj", "ha", "hb"]) {
        sh("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-f",
          join(dir, host),
        ])
      }
      const socket = join(dir, "agent.sock")
      // Run in the foreground as a child, so its pid never depends on the shell
      // flavour ssh-agent prints for.
      const agentProcess = spawn("ssh-agent", ["-D", "-a", socket], {
        stdio: "ignore",
      })
      cleanups.push(() => agentProcess.kill())
      for (let wait = 0; !existsSync(socket); wait++) {
        if (wait > 100) throw new Error("ssh-agent did not create its socket")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const agent = { SSH_AUTH_SOCK: socket }
      // The unlisted key comes first, and k3 is only a file on disk.
      for (const name of ["kx", "k1", "k2"]) {
        sh("ssh-add", [join(dir, name)], agent)
      }
      sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "ca")])
      const user = userInfo().username
      sh("ssh-keygen", [
        "-q",
        "-s",
        join(dir, "ca"),
        "-I",
        "kx-cert",
        "-n",
        user,
        join(dir, "kx.pub"),
      ])
      const ports = {
        hj: await freePort(),
        ha: await freePort(),
        hb: await freePort(),
      }
      const authorized: Record<string, string[]> = {
        hj: [unlisted],
        ha: [listed[1], unlisted],
        hb: [listed[2], unlisted],
      }
      ;(Object.keys(ports) as Array<keyof typeof ports>).forEach((host) => {
        writeFileSync(
          join(dir, `auth-${host}`),
          `${authorized[host].join("\n")}\n`,
        )
        writeFileSync(
          join(dir, `sshd-${host}`),
          [
            `Port ${ports[host]}`,
            "ListenAddress 127.0.0.1",
            `HostKey ${join(dir, host)}`,
            `AuthorizedKeysFile ${join(dir, `auth-${host}`)}`,
            "PasswordAuthentication no",
            `TrustedUserCAKeys ${join(dir, "ca.pub")}`,
            "UsePAM no",
            "StrictModes no",
            "MaxAuthTries 8",
            "AllowTcpForwarding yes",
            `PidFile ${join(dir, `pid-${host}`)}`,
            "LogLevel VERBOSE",
            "",
          ].join("\n"),
        )
        const daemon = spawn(
          SSHD,
          [
            "-D",
            "-e",
            "-f",
            join(dir, `sshd-${host}`),
            "-E",
            join(dir, `log-${host}`),
          ],
          { stdio: "ignore" },
        )
        cleanups.push(() => daemon.kill())
      })
      const knownHosts = join(dir, "known_hosts")
      writeFileSync(
        knownHosts,
        `[127.0.0.1]:${ports.hj} ${readFileSync(join(dir, "hj.pub"), "utf8")}`,
      )
      const config = join(dir, "config")
      const target = (name: string, port: number): string[] => [
        `Host ${name}`,
        "  HostName 127.0.0.1",
        `  Port ${port}`,
        `  User ${user}`,
        "  ProxyJump jumpalias",
        `  IdentityFile ${join(dir, "kx")}`,
        `  CertificateFile ${join(dir, "kx-cert.pub")}`,
        ...(name === "tgtb"
          ? [
              `  IdentityFile ~/${relative(userInfo().homedir, join(dir, "k3"))}`,
            ]
          : []),
        "  StrictHostKeyChecking no",
        "  UserKnownHostsFile /dev/null",
        "  LogLevel ERROR",
      ]
      writeFileSync(
        config,
        [
          ...target("tgta", ports.ha),
          ...target("tgtb", ports.hb),
          "Host jumpalias",
          "  HostName 127.0.0.1",
          `  Port ${ports.hj}`,
          `  User ${user}`,
          "  StrictHostKeyChecking yes",
          `  UserKnownHostsFile "${knownHosts}"`,
          "  LogLevel ERROR",
          "Host *",
          `  IdentityAgent ${socket}`,
          "",
        ].join("\n"),
      )
      // The user's own configuration, as every ssh the deploy starts reads it.
      const wrapper = join(dir, "ssh-wrapper")
      writeFileSync(wrapper, `#!/bin/sh\nexec ssh -F ${config} "$@"\n`, {
        mode: 0o755,
      })
      await new Promise((resolve) => setTimeout(resolve, 1500))
      {
        const fingerprint = (name: string): string =>
          sh("ssh-keygen", ["-lf", join(dir, `${name}.pub`)]).split(" ")[1]
        const accepted = (host: string): string[] =>
          [
            ...readFileSync(join(dir, `log-${host}`), "utf8").matchAll(
              /Accepted publickey for \S+ from \S+ port \d+ ssh2: \S+ (SHA256:\S+)/g,
            ),
          ].map((m) => m[1])
        const selected: string[] = []
        for (const [name, host] of [
          ["tgta", "ha"],
          ["tgtb", "hb"],
        ]) {
          await withSshPublicKeyIdentities(
            listed,
            "publickey",
            async (select) => {
              const identity = await select((args) =>
                probeSshLogin(`${user}@${name}`, args, { sshCommand: wrapper }),
              )
              expect(identity.found).toBe(true)
              const file = /IdentityFile=(\S+)/.exec(
                identity.sshCommonArgs,
              )?.[1]
              // k3 is named by its private file, the others by the public copy.
              selected.push(
                /operator-(\d)\.pub$/.exec(file ?? "")?.[1] ??
                  /\/k(\d)$/.exec(file ?? "")?.[1] ??
                  "",
              )
              // A command over the deploy's options rides the connection that logged in
              // with the selected key; it opens no login of its own.
              const before = accepted(host).length
              const output = execFileSync(
                wrapper,
                [
                  ...identity.sshCommonArgs.split(" "),
                  `${user}@${name}`,
                  "echo",
                  "over-master",
                ],
                { encoding: "utf8" },
              )
              expect(output.trim()).toBe("over-master")
              expect(accepted(host)).toHaveLength(before)
              // The newest login on the target is the master's: the selected key.
              expect(accepted(host).at(-1)).toBe(
                fingerprint(`k${selected.at(-1)}`),
              )
              // A new login the deploy's options make, as after a reboot, uses only
              // the selected key too: no shared connection, the unlisted key first in
              // the user's agent and a certificate in the user's config.
              const afterReconnect = accepted(host).length
              const fresh = identity.sshCommonArgs
                .replace(/-o ControlPath=\S+/, "-o ControlPath=none")
                .split(" ")
              // Not execFileSync: the key agent runs in this process.
              await promisify(execFile)(wrapper, [
                ...fresh,
                `${user}@${name}`,
                "true",
              ])
              expect(accepted(host)).toHaveLength(afterReconnect + 1)
              expect(accepted(host).at(-1)).toBe(
                fingerprint(`k${selected.at(-1)}`),
              )
            },
            { destination: `${user}@${name}`, sshCommand: wrapper },
          )
        }
        // A key the target does not authorize cannot become the deploy's connection,
        // even when the user's configuration (the unlisted file key) would log in.
        await expect(
          withSshPublicKeyIdentities(
            listed.slice(0, 1),
            "publickey",
            (select) => select(async () => true),
            { destination: `${user}@tgtb`, sshCommand: wrapper },
          ),
        ).rejects.toThrow("different key")
        // The second listed key is the one target A authorizes, the third target B's.
        expect(selected).toEqual(["2", "3"])
      }
    } finally {
      // Every cleanup runs; a process that already ended is fine, any other
      // failure is reported after the rest have run.
      const failures: unknown[] = []
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup()
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            failures.push(error)
          }
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "fixture cleanup failed")
      }
    }
  },
  60_000,
)
