import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { holdPort } from "@ha/configure-jest/src/hold-port"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { cleanUp, temporaryDirectory } from "../../test-support/proxmox"

// HOO-1144: "loading both the node and guest keys safely" and "both host keys pinned". A job's agent
// holds both keys, and Ansible, with the settings of src/ssh.yml, has to offer each machine its own and
// take only the server key the job was given, through an ssh like the one the launcher puts first on PATH.

afterAll(cleanUp)

const SSHD = "/usr/sbin/sshd"
const available = spawnSync(SSHD, ["-V"]).error === undefined

needsAnsible(available ? describe : describe.skip)("a job's login", () => {
  it.each(["sh", "powershell"])(
    "offers only its own key, and takes only the pinned server key, for a %s connection",
    async (shellType) => {
      const dir = temporaryDirectory()
      const file = (name: string) => path.join(dir, name)
      for (const name of ["host", "node", "guest", "changed"]) {
        execFileSync("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-C",
          name,
          "-f",
          file(name),
        ])
      }
      const port = await holdPort()
      // The server takes the key of this connection's machine, until the list is emptied below.
      const own = shellType === "powershell" ? "guest" : "node"
      fs.writeFileSync(
        file("sshd_config"),
        [
          `Port ${port}`,
          "ListenAddress 127.0.0.1",
          `HostKey "${file("host")}"`,
          `AuthorizedKeysFile "${file("authorized")}"`,
          "PasswordAuthentication no",
          "UsePAM no",
          "StrictModes no",
          "LogLevel VERBOSE",
          `PidFile "${file("sshd.pid")}"`,
          "",
        ].join("\n"),
      )
      fs.copyFileSync(file(`${own}.pub`), file("authorized"))
      const sshd = spawn(
        SSHD,
        ["-D", "-f", file("sshd_config"), "-E", file("log")],
        { stdio: "ignore" },
      )
      const socket = file("agent")
      const agent = spawn("ssh-agent", ["-D", "-a", socket], {
        stdio: "ignore",
      })
      try {
        const read = (name: string) =>
          fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : ""
        for (
          let wait = 0;
          !read("log").includes("Server listening") || !fs.existsSync(socket);
          wait++
        ) {
          if (wait > 100) throw new Error(`sshd or ssh-agent did not start`)
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          SSH_AUTH_SOCK: socket,
        }
        // The other machine's key first, which ssh would offer first.
        for (const name of own === "node"
          ? ["guest", "node"]
          : ["node", "guest"]) {
          execFileSync("ssh-add", ["-q", file(name)], { env })
          fs.rmSync(file(name))
        }
        const pin = (name: string) =>
          fs.writeFileSync(
            file(name === "host" ? "known_hosts" : "pinned_other"),
            `[127.0.0.1]:${port} ${read(`${name}.pub`)}`,
          )
        pin("host")
        pin("changed")
        // The computer's own global file trusts the server, as one left on a computer would. The
        // ssh first on PATH stands for the launcher's, which reads no config file of the account.
        fs.copyFileSync(file("known_hosts"), file("global_known_hosts"))
        fs.writeFileSync(
          file("ssh_config"),
          `GlobalKnownHostsFile "${file("global_known_hosts")}"\nIdentityFile none\n`,
        )
        const real = execFileSync("sh", ["-c", "command -v ssh"], {
          encoding: "utf8",
        }).trim()
        fs.mkdirSync(file("bin"))
        fs.writeFileSync(
          file("bin/ssh"),
          `#!/bin/sh\nexec '${real}' -F '${file("ssh_config")}' "$@"\n`,
          { mode: 0o755 },
        )
        fs.writeFileSync(
          file("login.yml"),
          [
            "- hosts: all",
            "  gather_facts: false",
            "  connection: ssh",
            `  vars_files: ["${path.join(__dirname, "../../../../k8s-ci/src/ssh.yml")}"]`,
            "  tasks:",
            "    - ansible.builtin.raw: exit 0",
            "",
          ].join("\n"),
        )
        const login = (knownHosts = "known_hosts") =>
          spawnSync(
            "ansible-playbook",
            [
              "-i",
              "127.0.0.1,",
              file("login.yml"),
              "-e",
              JSON.stringify({
                ansible_shell_type: shellType,
                ansible_port: port,
                ansible_user: os.userInfo().username,
              }),
            ],
            {
              encoding: "utf8",
              timeout: 30_000,
              env: {
                ...env,
                PATH: `${file("bin")}:${env.PATH}`,
                HOME_OPS_KNOWN_HOSTS: file(knownHosts),
                HOME_OPS_IDENTITY: file("node.pub"),
                HOME_OPS_GUEST_IDENTITY: file("guest.pub"),
                ANSIBLE_HOME: file("ansible"),
                ANSIBLE_LOCAL_TEMP: file("ansible-tmp"),
                ANSIBLE_NOCOLOR: "1",
              },
            },
          )
        const signedIn = login()
        expect({ status: signedIn.status, said: signedIn.stdout }).toEqual({
          status: 0,
          said: expect.any(String),
        })

        const changed = login("pinned_other")
        expect(changed.status).not.toBe(0)
        expect(changed.stdout).toMatch(
          /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/,
        )

        // A server that takes no key is offered every key ssh would ever offer it.
        fs.writeFileSync(file("authorized"), "")
        const before = read("log").length
        expect(login().status).not.toBe(0)
        const refused = read("log")
          .slice(before)
          .split("\n")
          .flatMap(
            (line) => /Failed publickey.*?(SHA256:\S+)/.exec(line)?.[1] ?? [],
          )
        const fingerprint = execFileSync(
          "ssh-keygen",
          ["-l", "-f", file(`${own}.pub`)],
          { encoding: "utf8" },
        ).split(" ")[1]
        expect(refused).toEqual([fingerprint])
      } finally {
        sshd.kill()
        agent.kill()
      }
    },
    60_000,
  )
})
