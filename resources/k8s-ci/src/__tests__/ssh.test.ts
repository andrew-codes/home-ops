import { runPlaybook } from "@ha/ansible"
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import {
  sshdAvailable,
  withSshServers,
} from "@ha/ssh-public-keys/test-support/ssh-servers"
import type { SshServers } from "@ha/ssh-public-keys/test-support/ssh-servers"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"

// Every playbook of the CI clusters logs in with the settings of ssh.yml, as root on a node or a VM,
// so the key it checks must come from the known hosts file it names, or from the caller that hands
// runPlaybook the node's saved key. Real ansible-playbook and ssh against unprivileged sshds.
const address = "192.0.2.1"

const withMachine = (
  body: (
    servers: SshServers,
    server: Awaited<ReturnType<SshServers["serve"]>>,
    playbook: string,
  ) => Promise<void> | void,
) =>
  withSshServers(async (servers) => {
    const playbook = path.join(servers.dir, "play.yml")
    fs.writeFileSync(
      playbook,
      JSON.stringify([
        {
          hosts: "all",
          gather_facts: false,
          vars_files: [path.join(__dirname, "..", "ssh.yml")],
          tasks: [{ "ansible.builtin.raw": "{{ command | default('true') }}" }],
        },
      ]),
    )
    await body(servers, await servers.serve("k8s-ci", address), playbook)
  })

;(sshdAvailable ? needsAnsible(describe) : describe.skip)("ssh.yml", () => {
  const play = (playbook: string, knownHosts: string, command = "true") => {
    const { status, stdout, stderr } = spawnSync(
      "ansible-playbook",
      [
        ...["--inventory", `${address},`, playbook],
        "--extra-vars",
        JSON.stringify({ known_hosts_file: knownHosts, command }),
        "-v",
      ],
      {
        encoding: "utf8",
        // ssh.yml has to win over the environment of whoever runs a play.
        env: { ...process.env, ANSIBLE_HOST_KEY_CHECKING: "False" },
      },
    )
    return { status, output: stdout + stderr }
  }

  // HOO-1506: a job's agent holds the other machines' keys, so no machine gets it.
  it("forwards no agent, also where the caller's ssh settings forward one", () =>
    withMachine(async (servers, server, playbook) => {
      const socket = path.join(servers.dir, "agent.sock")
      const agent = spawn("ssh-agent", ["-D", "-a", socket], {
        stdio: ["ignore", "pipe", "ignore"],
      })
      try {
        await once(agent.stdout!, "data")
        fs.writeFileSync(
          servers.config,
          `ForwardAgent yes\nIdentityAgent "${socket}"\n` +
            fs.readFileSync(servers.config, "utf8"),
        )
        const knownHosts = path.join(servers.dir, "known_hosts")
        fs.writeFileSync(knownHosts, `${address} ${server.host.hostKey}\n`)

        const { output } = play(
          playbook,
          knownHosts,
          'echo "agent=${SSH_AUTH_SOCK:-none}"',
        )

        expect(output).toContain("agent=none")
      } finally {
        agent.kill()
      }
    }))

  // Both Ansible and ssh split an unquoted path at a blank, such as the one in macOS's
  // "Application Support".
  it.each(["ssh", "Application Support"])(
    "holds a login to the known hosts file it names, in a folder named %s",
    (folder) =>
      withMachine(async (servers, server, playbook) => {
        const knownHosts = path.join(servers.dir, folder, "known_hosts")
        const cut = path.join(servers.dir, "Application")
        const right = `${address} ${server.host.hostKey}\n`
        await server.rebuild()
        const presented = `${address} ${server.host.hostKey}\n`
        fs.mkdirSync(path.dirname(knownHosts))

        fs.writeFileSync(knownHosts, presented)
        fs.writeFileSync(cut, right)
        // Not "failed=0" in the recap, which Ansible prints for a refused login too.
        expect(play(playbook, knownHosts)).toMatchObject({ status: 0 })

        fs.writeFileSync(knownHosts, right)
        fs.writeFileSync(cut, presented)
        const refused = play(playbook, knownHosts)
        expect(refused.status).not.toBe(0)
        expect(refused.output).toContain("Host key verification failed")
        expect(fs.readFileSync(cut, "utf8")).toBe(presented)
        expect(server.signIns()).toBe(1)
      }),
    60_000,
  )

  // Each of these makes ssh accept the key the machine presents, though the named file has another.
  it.each([
    [
      "the computer's global known hosts file",
      (file: string) => `Host *\n  GlobalKnownHostsFile ${file}\n`,
    ],
    [
      "a command that prints known hosts",
      (file: string) => `Host *\n  KnownHostsCommand /bin/cat ${file}\n`,
    ],
    [
      "another name for the machine",
      () => `Host ${address}\n  HostKeyAlias another-machine\n`,
    ],
  ])("takes no key from %s", (_source, settings) =>
    withMachine(async (servers, server, playbook) => {
      const saved = server.host.hostKey
      await server.rebuild()
      const presented = server.host.hostKey
      const elsewhere = path.join(servers.dir, "elsewhere")
      const knownHosts = path.join(servers.dir, "known_hosts")
      fs.writeFileSync(elsewhere, `${address} ${presented}\n`)
      fs.writeFileSync(
        knownHosts,
        `${address} ${saved}\nanother-machine ${presented}\n`,
      )
      fs.writeFileSync(
        servers.config,
        settings(elsewhere) + fs.readFileSync(servers.config, "utf8"),
      )

      const { status, output } = play(playbook, knownHosts)

      expect(output).toContain("Host key verification failed")
      expect(status).not.toBe(0)
      expect(server.signIns()).toBe(0)
    }),
  )

  // The plays on the Proxmox node: a key this computer once recorded for it does not count.
  it(
    "trusts the node's saved key alone when the play is given one",
    () =>
      withMachine(async (servers, server, playbook) => {
        const saved = server.host
        const knownHosts = path.join(servers.dir, "known_hosts")
        const run = () =>
          runPlaybook(playbook, [saved], { known_hosts_file: knownHosts })

        fs.writeFileSync(knownHosts, "")
        await run()
        expect(server.signIns()).toBe(1)

        await server.rebuild()
        fs.writeFileSync(knownHosts, `${address} ${server.host.hostKey}\n`)
        await expect(run()).rejects.toThrow(`k8s-ci (${address})`)
        // As when the node answers only after the check.
        servers.silentAtTheCheck(address)
        await expect(run()).rejects.toThrow()
        expect(server.signIns()).toBe(1)
      }),
    60_000,
  )
})
