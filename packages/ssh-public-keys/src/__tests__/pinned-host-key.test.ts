import {
  probeSshLogin,
  withPinnedPasswordLogin,
  withSshPublicKeyIdentities,
} from "../index"
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import os, { userInfo } from "node:os"
import { join } from "node:path"

// Intent: the captain's choice on HOO-612 "Pin three verified keys; recheck a key when it
// changes". A deploy connection to a node with a pinned host key logs in to that key only;
// the same node under another key, a rebuilt machine, is refused until the new key is
// verified. Real ssh against one unprivileged sshd.
//
// The deploy's temp folder may hold a blank, as macOS's "Application Support" does: the pin must
// still be what ssh checks, not a file at the part of the path before the blank.
const SSHD = "/usr/sbin/sshd"
const available =
  spawnSync(SSHD, ["-V"]).error === undefined &&
  spawnSync("ssh-keygen", ["-?"]).error === undefined

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

;(available ? test : test.skip).each(["temp", "Application Support"])(
  "a pinned host key is the only one the deploy's connection accepts, with the temp folder named %s",
  async (tempName) => {
    const dir = mkdtempSync(join(os.tmpdir(), "pinned-host-key-"))
    const stops: Array<() => void> = [
      () => rmSync(dir, { recursive: true, force: true }),
    ]
    try {
      const keygen = (name: string, comment = name): string => {
        execFileSync("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-C",
          comment,
          "-f",
          join(dir, name),
        ])
        return readFileSync(join(dir, `${name}.pub`), "utf8").trim()
      }
      const operator = keygen("operator")
      const hostKey = keygen("host")
      const otherHostKey = keygen("other")
      const user = userInfo().username
      const port = await freePort()
      writeFileSync(join(dir, "auth"), `${operator}\n`)
      writeFileSync(
        join(dir, "sshd"),
        [
          `Port ${port}`,
          "ListenAddress 127.0.0.1",
          `HostKey "${join(dir, "host")}"`,
          `AuthorizedKeysFile "${join(dir, "auth")}"`,
          "PasswordAuthentication no",
          "UsePAM no",
          "StrictModes no",
          `PidFile "${join(dir, "pid")}"`,
          "",
        ].join("\n"),
      )
      const daemon = spawn(
        SSHD,
        ["-D", "-e", "-f", join(dir, "sshd"), "-E", join(dir, "log")],
        {
          stdio: "ignore",
        },
      )
      stops.push(() => daemon.kill())
      // HostKeyAlias keeps the lookup under the name the pin is written for, whatever the port.
      const config = join(dir, "config")
      writeFileSync(
        config,
        [
          "Host node",
          "  HostName 127.0.0.1",
          `  Port ${port}`,
          `  User ${user}`,
          "  HostKeyAlias node",
          "  LogLevel ERROR",
          "",
        ].join("\n"),
      )
      // A configured source that vouches for the key the node really has; the pin must still win.
      const vouch = join(dir, "vouch")
      writeFileSync(vouch, `#!/bin/sh\necho "node ${hostKey}"\n`, {
        mode: 0o755,
      })
      writeFileSync(
        config,
        `${readFileSync(config, "utf8")}Host *\n  KnownHostsCommand "${vouch}"\n`,
      )
      const socket = join(dir, "agent.sock")
      const agent = spawn("ssh-agent", ["-D", "-a", socket], {
        stdio: "ignore",
      })
      stops.push(() => agent.kill())
      for (let wait = 0; !existsSync(socket); wait++) {
        if (wait > 100) throw new Error("ssh-agent did not create its socket")
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      execFileSync("ssh-add", [join(dir, "operator")], {
        env: { ...process.env, SSH_AUTH_SOCK: socket },
        stdio: "ignore",
      })
      writeFileSync(
        config,
        `${readFileSync(config, "utf8")}Host *\n  IdentityAgent "${socket}"\n`,
      )
      const wrapper = join(dir, "ssh-wrapper")
      writeFileSync(wrapper, `#!/bin/sh\nexec ssh -F "${config}" "$@"\n`, {
        mode: 0o755,
      })
      await new Promise((resolve) => setTimeout(resolve, 1500))

      const tempFolder = join(dir, tempName)
      mkdirSync(tempFolder)
      const temp = jest.spyOn(os, "tmpdir").mockReturnValue(tempFolder)
      stops.push(() => temp.mockRestore())
      // Where "Application Support" is cut at its blank: it vouches for the key the node really has.
      const cut = join(dir, "Application")
      writeFileSync(cut, `node ${hostKey}\n`)

      const attempt = (pinned: string) =>
        withSshPublicKeyIdentities(
          [operator],
          "publickey",
          async (select) => {
            const identity = await select((args) =>
              probeSshLogin(`${user}@node`, args, { sshCommand: wrapper }),
            )
            let output = ""
            let refused = ""
            try {
              output = (
                await promisify(execFile)(wrapper, [
                  // Ansible's own option comes first when host key checking is left off.
                  ...(identity.ansibleVars.ansible_host_key_checking === "true"
                    ? []
                    : ["-o", "StrictHostKeyChecking=no"]),
                  ...identity.sshCommonArgs.split(" "),
                  `${user}@node`,
                  "echo",
                  "reached",
                ])
              ).stdout
            } catch (failure) {
              refused = String(
                (failure as { stderr?: Buffer }).stderr ?? failure,
              )
            }
            return { identity, output: output.trim(), refused }
          },
          { destination: `${user}@node`, sshCommand: wrapper, hostKey: pinned },
        )

      const right = await attempt(hostKey)
      expect(right.identity.found).toBe(true)
      expect(right.identity.ansibleVars.ansible_host_key_checking).toBe("true")
      expect(right.output).toBe("reached")
      // Only a temp folder the options cannot carry is left for another.
      expect(right.identity.sshCommonArgs.includes(`=${tempFolder}/`)).toBe(
        !/\s/.test(tempFolder),
      )

      // The same node under another key: not logged in, and the deploy's options refuse it, even
      // though a configured KnownHostsCommand vouches for the key the node really has.
      const changed = await attempt(otherHostKey)
      expect(changed.identity.found).toBe(false)
      expect(changed.output).toBe("")
      expect(changed.refused).toContain("Host key verification failed")

      // The password login of the PBS VM, which runs the ssh found on PATH: only the machine that
      // holds the pinned key gets as far as being asked for a login, and it is offered no key.
      const bin = join(dir, "bin")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "ssh"),
        readFileSync(wrapper, "utf8").replace(
          "exec ssh",
          `exec ${execFileSync("/bin/sh", ["-c", "command -v ssh"], { encoding: "utf8" }).trim()}`,
        ),
        {
          mode: 0o755,
        },
      )
      const previousPath = process.env.PATH
      process.env.PATH = `${bin}:${previousPath}`
      stops.push(() => {
        process.env.PATH = previousPath
      })
      const passwordLogin = (pinned: string) =>
        withPinnedPasswordLogin(`${user}@node`, pinned, async (vars) => {
          const failure = await promisify(execFile)(
            "ssh",
            [
              ...vars.ansible_ssh_common_args.split(" "),
              "-v",
              "-o",
              "BatchMode=yes",
              `${user}@node`,
              "true",
            ],
            { env: process.env },
          ).catch((caught: { stderr: string }) => caught)
          return { vars, log: String(failure.stderr) }
        })

      const pbs = await passwordLogin(hostKey)
      expect(pbs.vars.ansible_host_key_checking).toBe("true")
      expect(pbs.vars.ansible_ssh_password_mechanism).toBe("sshpass")
      expect(pbs.log).toContain("Permission denied")
      expect(pbs.log).not.toContain("Offering public key")
      const elsewhere = await passwordLogin(otherHostKey)
      expect(elsewhere.log).toContain("Host key verification failed")
      expect(elsewhere.log).not.toContain("Permission denied")
      expect(readFileSync(cut, "utf8")).toBe(`node ${hostKey}\n`)
    } finally {
      for (const stop of stops.reverse()) {
        try {
          stop()
        } catch {
          // an already ended process is fine
        }
      }
    }
  },
  60_000,
)

// Review of 397162f1, pbs-ssh-config-probe: the account's ssh settings can run commands, so a password
// login asks ssh nothing about them.
test("a pinned password login runs no ssh before the deploy does", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "password-login-"))
  const previousPath = process.env.PATH
  try {
    const ran = join(dir, "ran")
    writeFileSync(join(dir, "ssh"), `#!/bin/sh\necho "$@" >> '${ran}'\n`, {
      mode: 0o755,
    })
    process.env.PATH = `${dir}:${previousPath}`
    execFileSync("ssh-keygen", [
      ...["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "host")],
    ])
    const hostKey = readFileSync(join(dir, "host.pub"), "utf8").trim()
    await withPinnedPasswordLogin("root@192.0.2.50", hostKey, async () => {
      expect(existsSync(ran)).toBe(false)
    })
  } finally {
    process.env.PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a host key that is not one public key line is refused before any connection", async () => {
  await expect(
    withSshPublicKeyIdentities(
      ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsHostKeyStandIn operator"],
      "publickey",
      async () => undefined,
      { destination: "root@node", hostKey: "not a key" },
    ),
  ).rejects.toThrow("not one public key line")
})
