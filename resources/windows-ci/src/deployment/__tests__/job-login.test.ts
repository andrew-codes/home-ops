import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { holdPort } from "@ha/configure-jest/src/hold-port"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { cleanUp, temporaryDirectory } from "../../test-support/proxmox"

// HOO-1144: "loading both the node and guest keys safely". A job's agent holds both, and the plays of
// src/ssh.yml have to offer each machine its own, through the ssh the launcher puts first on PATH.

afterAll(cleanUp)

const SSHD = "/usr/sbin/sshd"
const available = spawnSync(SSHD, ["-V"]).error === undefined

needsAnsible(available ? describe : describe.skip)("a job's login", () => {
  it.each(["sh", "powershell"])(
    "offers only its own key for a %s connection",
    async (shellType) => {
      const dir = temporaryDirectory()
      const file = (name: string) => path.join(dir, name)
      for (const name of ["host", "node", "guest"]) {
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
        const env = { ...process.env, SSH_AUTH_SOCK: socket }
        // The other machine's key first, which ssh would offer first.
        for (const name of own === "node"
          ? ["guest", "node"]
          : ["node", "guest"]) {
          execFileSync("ssh-add", ["-q", file(name)], { env })
          fs.rmSync(file(name))
        }
        fs.writeFileSync(
          file("known_hosts"),
          `[127.0.0.1]:${port} ${read("host.pub")}`,
        )
        fs.writeFileSync(
          file("args.yml"),
          [
            "- hosts: all",
            "  gather_facts: false",
            "  connection: local",
            `  vars_files: ["${path.join(__dirname, "../../../../k8s-ci/src/ssh.yml")}"]`,
            "  tasks:",
            "    - ansible.builtin.debug:",
            "        msg: ARGS={{ ansible_ssh_common_args | b64encode }}",
            "",
          ].join("\n"),
        )
        const rendered = execFileSync(
          "ansible-playbook",
          [
            "-i",
            "localhost,",
            file("args.yml"),
            "-e",
            JSON.stringify({ ansible_shell_type: shellType }),
          ],
          {
            encoding: "utf8",
            env: {
              ...env,
              HOME_OPS_KNOWN_HOSTS: file("known_hosts"),
              HOME_OPS_IDENTITY: file("node.pub"),
              HOME_OPS_GUEST_IDENTITY: file("guest.pub"),
              ANSIBLE_NOCOLOR: "1",
              ANSIBLE_LOCALHOST_WARNING: "False",
            },
          },
        )
        const encoded = /ARGS=([A-Za-z0-9+/=]+)/.exec(rendered)![1]
        const args = Buffer.from(encoded, "base64").toString()
        // As the launcher's stand-in runs ssh (write_stand_ins), with the options split as
        // Ansible splits them, which is as a shell does.
        const login = () =>
          spawnSync(
            "sh",
            [
              "-c",
              `exec ssh -F none -o IdentityFile=none ${args} -o BatchMode=yes -p ${port} ${os.userInfo().username}@127.0.0.1 true`,
            ],
            { encoding: "utf8", env, timeout: 30_000 },
          )
        const signedIn = login()
        expect({ status: signedIn.status, error: signedIn.stderr }).toEqual({
          status: 0,
          error: expect.any(String),
        })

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
