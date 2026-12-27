import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  sshdAvailable,
  type SshLab,
  withSshLab,
} from "../../test-support/ssh-lab"
import { connectHost } from "../host"
import { rememberHostKey, trustArgs } from "../host-trust"
import { runPlaybook } from "../playbook"

// runPlaybook reads its secrets from a pipe only on macOS.
const available =
  process.platform === "darwin" &&
  sshdAvailable &&
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

/**
 * The lab's connections as the deploy makes them. `connect` is the deploy's own connection
 * (host.ts, with the lab's port in place of 22 and the lab's `earlier_known_hosts` in place of the
 * operator's ~/.ssh/known_hosts): remember the key, the probe and the shared connection, then a
 * fresh reconnect with the deploy's options (what Ansible runs once the shared connection is gone)
 * and a play over them. `later` is a fresh connection with only the deploy's host key options, as
 * a later one after the first.
 */
const connections = ({ dir, port, me, wrapper }: SshLab) => {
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
  const connect = (
    knownHostsFile: string,
    legacyKnownHostsFile?: string,
    knownHostOnly = false,
  ) =>
    connectHost(
      {
        ip: "127.0.0.1",
        port,
        username: me,
        keys,
        knownHostsFile,
        knownHostOnly,
        earlierKnownHostsFile: path.join(dir, "earlier_known_hosts"),
        legacyKnownHostsFile:
          legacyKnownHostsFile ?? path.join(dir, "no_legacy_known_hosts"),
      },
      async (host) => {
        const again = await reconnect(host.hostVars.ansible_ssh_common_args)
        await runPlaybook(play, host.ip, host.hostVars, host.secretVars)
        return { reconnected: again.status === 0, log: again.stderr }
      },
    )
  const later = (knownHostsFile: string) =>
    reconnect(trustArgs("127.0.0.1", port, knownHostsFile).join(" "))
  return { connect, later }
}

/** Runs `body` with the lab's ssh first on PATH, where the deploy and Ansible look for ssh. */
const withLab = (
  prefix: string,
  body: (lab: SshLab & ReturnType<typeof connections>) => Promise<void>,
) => withSshLab(prefix, (lab) => body({ ...lab, ...connections(lab) }))

jest.setTimeout(120_000)

// Intent: the captain's choice on the review of the Mac mini deploy, "Bind trust to the Mac address
// and keep jump routes": the deploy sends the admin password over SSH, so every connection (the
// probe, the shared one and Ansible's) is held to the first key the Mac's address showed, kept in
// that address's own file, however the computer's ssh configuration redirects, trusts or vouches.
;(available ? test : test.skip)(
  "every connection is held to the first host key the Mac's address showed",
  () =>
    withLab(
      "mac-mini-trust-",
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
          `UserKnownHostsFile "${path.join(dir, "user_known_hosts")}"`,
          `GlobalKnownHostsFile "${path.join(dir, "global_known_hosts")}"`,
          `KnownHostsCommand /bin/cat ${path.join(dir, "vouched")}`,
          "StrictHostKeyChecking no",
          "UpdateHostKeys yes",
          "CheckHostIP yes",
        ])
        const file = path.join(dir, "trust", "mac-mini-127.0.0.1.known_hosts")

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

        // Only the first sight learns a key: a later deploy, and a reconnect, meet a file that lost
        // its record and refuse the host instead of learning it again.
        writeFileSync(file, "")
        await startDaemon("hostA")
        await expect(connect(file)).rejects.toThrow(
          /holds no host key for 127\.0\.0\.1, so the deploy stops before any connection/,
        )
        const unknown = await later(file)
        expect(unknown.status).not.toBe(0)
        expect(unknown.stderr).toContain("Host key verification failed")
        expect(records(file)).toEqual([])
      },
    ),
)

// Intent: the review finding that the per-address file must not discard the key earlier deploys
// kept in the operator's known hosts: a deploy that meets no file of its own holds the Mac to that
// key from its first connection, so an impostor at the address gets no login, and leaves the
// operator's known hosts as it was.
;(available ? test : test.skip)(
  "the key earlier deploys kept for the Mac is copied into its own file before any login",
  () =>
    withLab(
      "mac-mini-adopt-",
      async ({
        dir,
        keygen,
        publicKey,
        port,
        startDaemon,
        connect,
        records,
      }) => {
        keygen("hostA")
        keygen("hostB")
        keygen("other")
        // The operator's known hosts as earlier deploys left it: other hosts beside the Mac's record.
        const earlier = path.join(dir, "earlier_known_hosts")
        const earlierText = [
          `192.0.2.20 ${publicKey("other")}`,
          `[127.0.0.1]:${port} ${publicKey("hostA")}`,
          `@cert-authority * ${publicKey("other")}`,
          "",
        ].join("\n")
        writeFileSync(earlier, earlierText)
        const file = path.join(dir, "trust", "mac-mini-127.0.0.1.known_hosts")

        await startDaemon("hostB")
        await expect(connect(file)).rejects.toThrow(
          /rejects every key in the operator list/,
        )
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])

        await startDaemon("hostA")
        expect(await connect(file)).toEqual({ reconnected: true, log: "" })
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])
        // A copy: the operator's known hosts keeps the Mac's record and every other line.
        expect(readFileSync(earlier, "utf8")).toBe(earlierText)
      },
    ),
)

// Intent: the captain's ask to carry the Mac's saved host key over the rename to mac-mini (HOO-981):
// the per-address file the earlier name kept is copied into the new one before any login, so the
// deploy does not learn the key again.
;(available ? test : test.skip)(
  "the key the earlier name kept for the Mac is copied into its new file before any login",
  () =>
    withLab(
      "mac-mini-rename-",
      async ({
        dir,
        keygen,
        publicKey,
        port,
        startDaemon,
        connect,
        records,
      }) => {
        keygen("hostA")
        keygen("hostB")
        const legacy = path.join(dir, "legacy_known_hosts")
        writeFileSync(legacy, `[127.0.0.1]:${port} ${publicKey("hostA")}\n`)
        const file = path.join(dir, "trust", "mac-mini-127.0.0.1.known_hosts")

        await startDaemon("hostB")
        await expect(connect(file, legacy)).rejects.toThrow(
          /rejects every key in the operator list/,
        )
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])

        await startDaemon("hostA")
        expect(await connect(file, legacy)).toEqual({
          reconnected: true,
          log: "",
        })
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])
      },
    ),
)

// Intent: the review finding that switching to the per-address file must not weaken trust: a key the
// operator's known hosts revokes for the Mac is neither adopted nor learned at first sight, whether
// a trusted record names it too or the revocation is the only record.
;(available ? test : test.skip)(
  "a key the earlier known hosts revokes for the Mac is never trusted after the copy",
  () =>
    withLab(
      "mac-mini-revoked-",
      async ({
        dir,
        keygen,
        publicKey,
        port,
        startDaemon,
        connect,
        records,
      }) => {
        keygen("hostA")
        await startDaemon("hostA")
        const earlier = path.join(dir, "earlier_known_hosts")
        const stores = [
          {
            store: "trusted-and-revoked",
            lines: [
              `[127.0.0.1]:${port} ${publicKey("hostA")}`,
              `@revoked [127.0.0.1]:${port} ${publicKey("hostA")}`,
            ],
          },
          {
            store: "revoked-alone-for-every-host",
            lines: [`@revoked * ${publicKey("hostA")}`],
          },
        ]
        for (const { store, lines } of stores) {
          writeFileSync(earlier, `${lines.join("\n")}\n`)
          const file = path.join(dir, store, "mac-mini-127.0.0.1.known_hosts")
          await expect(connect(file)).rejects.toThrow(
            /holds no host key for 127\.0\.0\.1 after the first connection/,
          )
          expect({ store, records: records(file) }).toEqual({
            store,
            records: [`@revoked 127.0.0.1 ${publicKey("hostA")}`],
          })
          // The next deploy meets the file and stops before any connection.
          await expect(connect(file)).rejects.toThrow(
            /holds no host key for 127\.0\.0\.1, so the deploy stops before any connection/,
          )
        }
      },
    ),
)

// HOO-1064: The scoped deploy uses only an already verified server key and never changes trust.
;(available ? test : test.skip)(
  "the scoped deploy accepts the saved server key and leaves missing or changed trust untouched",
  () =>
    withLab(
      "mac-mini-part-trust-",
      async ({ dir, keygen, publicKey, startDaemon, connect }) => {
        keygen("hostA")
        keygen("hostB")
        const file = path.join(dir, "known_hosts")
        await startDaemon("hostA")
        await expect(connect(file, undefined, true)).rejects.toThrow(
          /requires an already verified server key/,
        )
        expect(existsSync(file)).toBe(false)
        for (const [name, matches] of [
          ["hostA", true],
          ["hostB", false],
        ] as const) {
          const saved = `127.0.0.1 ${publicKey(name)}\n`
          writeFileSync(file, saved)
          if (matches)
            expect(await connect(file, undefined, true)).toEqual({
              reconnected: true,
              log: "",
            })
          else
            await expect(connect(file, undefined, true)).rejects.toThrow(
              /requires an already verified server key/,
            )
          expect(readFileSync(file, "utf8")).toBe(saved)
        }
      },
    ),
)

// The ordinary Mac deploy keeps configured routes. HOO-1064 authorizes direct CLI-only connections.
;(available ? test : test.skip)(
  "ordinary deploy uses the configured route but the scoped deploy refuses proxies",
  () =>
    withLab(
      "mac-mini-route-",
      async ({
        dir,
        keygen,
        publicKey,
        port,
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
        const file = path.join(dir, "trust", "mac-mini-127.0.0.1.known_hosts")
        await startDaemon("hostA")

        expect(await connect(file)).toEqual({ reconnected: true, log: "" })
        expect(records(file)).toEqual([`127.0.0.1 ${publicKey("hostA")}`])
        // Every connection went through the proxy, to the address the deploy names.
        const hops = readFileSync(routed, "utf8").trim().split("\n")
        expect(hops.length).toBeGreaterThanOrEqual(4)
        expect(new Set(hops).size).toBe(1)
        expect(hops[0]).toMatch(/^127\.0\.0\.1:\d+$/)

        const saved = readFileSync(file, "utf8")
        const requireDirect = /direct SSH connection.*ProxyJump or ProxyCommand/
        await expect(connect(file, undefined, true)).rejects.toThrow(
          requireDirect,
        )
        expect(readFileSync(routed, "utf8").trim().split("\n")).toEqual(hops)

        configure([`ProxyJump 127.0.0.2:${port}`])
        await expect(connect(file, undefined, true)).rejects.toThrow(
          requireDirect,
        )
        expect(readFileSync(file, "utf8")).toBe(saved)
      },
    ),
)

// Intent: the same choice: a Mac whose key could not be kept gets no login, so no password follows.
;(available ? test : test.skip)(
  "a known hosts file that keeps nothing stops the deploy before any login",
  () =>
    withLab("mac-mini-sink-", async ({ dir, keygen, startDaemon, connect }) => {
      keygen("hostA")
      await startDaemon("hostA")
      const sink = path.join(dir, "sink")
      symlinkSync("/dev/null", sink)
      await expect(connect(sink)).rejects.toThrow(
        /holds no host key for 127\.0\.0\.1/,
      )
    }),
)

// ssh splits a known hosts path at a blank, so the first sight of the Mac would keep its key in the
// file at the first part of the path, where no later deploy looks for it.
;(sshdAvailable ? test : test.skip)(
  "a known hosts path with a blank stops the deploy before ssh writes the key at the first part of it",
  () =>
    withSshLab(
      "mac-runner-blank-",
      async ({ dir, keygen, startDaemon, port, me }) => {
        keygen("hostA")
        await startDaemon("hostA")
        await expect(
          rememberHostKey(
            `${me}@127.0.0.1`,
            "127.0.0.1",
            port,
            path.join(dir, "Application Support", "known_hosts"),
            path.join(dir, "earlier_known_hosts"),
          ),
        ).rejects.toThrow(/has a blank in its path/)
        expect(existsSync(path.join(dir, "Application"))).toBe(false)
        expect(existsSync(path.join(dir, "Application Support"))).toBe(false)
      },
    ),
)
