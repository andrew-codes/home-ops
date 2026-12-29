import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { holdPort } from "@ha/configure-jest/src/hold-port"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { withSshSession } from "../../scripts/ssh-session"

// Every playbook of the CI clusters logs in with the settings of ssh.yml, as root on a node or a VM,
// so the key it checks must come from the known hosts file it names. Both Ansible and ssh split an
// unquoted path at a blank, such as the one in macOS's "Application Support". Real ansible-playbook
// and ssh against one unprivileged sshd.
const SSHD = "/usr/sbin/sshd"
const available =
  spawnSync(SSHD, ["-V"]).error === undefined &&
  spawnSync("ssh-keygen", ["-?"]).error === undefined

const answers = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.connect(port, "127.0.0.1")
    probe.on("connect", () => (probe.destroy(), resolve(true)))
    probe.on("error", () => resolve(false))
  })

;(available ? needsAnsible(describe) : describe.skip)("ssh.yml", () => {
  let dir: string
  let port: number
  let sshd: ChildProcess | undefined
  let config: string
  let log: string

  const start = async () => {
    sshd = spawn(SSHD, ["-D", "-E", log, "-f", config], { stdio: "ignore" })
    for (let wait = 0; !(await answers(port)); wait++) {
      if (wait > 100) throw new Error("sshd did not start")
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  const stop = async () => {
    const stopping = sshd
    if (!stopping) return
    sshd = undefined
    stopping.kill()
    await new Promise((resolve) => stopping.once("close", resolve))
  }

  const publicKey = (name: string) =>
    fs.readFileSync(path.join(dir, `${name}.pub`), "utf8").trim()

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-ci-ssh-"))
    for (const name of ["host", "other", "operator"]) {
      spawnSync("ssh-keygen", [
        ...["-q", "-t", "ed25519", "-N", "", "-C", name],
        ...["-f", path.join(dir, name)],
      ])
    }
    port = await holdPort()
    config = path.join(dir, "sshd")
    log = path.join(dir, "log")
    fs.writeFileSync(
      config,
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey "${path.join(dir, "host")}"`,
        `AuthorizedKeysFile "${path.join(dir, "operator.pub")}"`,
        "PasswordAuthentication no",
        "UsePAM no",
        "StrictModes no",
        "PidFile none",
        // Names every connection, also one that ends before a sign-in.
        "LogLevel VERBOSE",
        "",
      ].join("\n"),
    )
    await start()
    fs.writeFileSync(
      path.join(dir, "play.yml"),
      JSON.stringify([
        {
          hosts: "all",
          gather_facts: false,
          vars_files: [path.join(__dirname, "..", "ssh.yml")],
          tasks: [{ "ansible.builtin.raw": "{{ command }}" }],
        },
      ]),
    )
  })

  afterAll(async () => {
    await stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // HOO-1506: a job's agent holds the other machines' keys, so no machine gets it.
  it("forwards no agent, also where the caller's ssh settings forward one", async () => {
    const socket = path.join(dir, "agent.sock")
    const agent = spawn("ssh-agent", ["-D", "-a", socket], {
      stdio: ["ignore", "pipe", "ignore"],
    })
    try {
      await once(agent.stdout!, "data")
      const settings = path.join(dir, "forwarding")
      fs.writeFileSync(
        settings,
        `ForwardAgent yes\nIdentityAgent "${socket}"\n`,
      )
      const knownHosts = path.join(dir, "forwarding_known_hosts")
      fs.writeFileSync(knownHosts, `[127.0.0.1]:${port} ${publicKey("host")}\n`)

      const done = play(knownHosts, {
        ansible_ssh_extra_args: `-F "${settings}"`,
        command: 'echo "agent=${SSH_AUTH_SOCK:-none}"',
      })

      expect(done.stdout).toContain("agent=none")
    } finally {
      agent.kill()
    }
  }, 60_000)

  const playArgs = (
    file: string,
    knownHosts: string,
    more: Record<string, string> = {},
  ) => [
    ...["--inventory", "127.0.0.1,", path.join(dir, file)],
    "--extra-vars",
    JSON.stringify({
      known_hosts_file: knownHosts,
      ansible_port: port,
      ansible_ssh_private_key_file: path.join(dir, "operator"),
      // The settings of whoever runs the test: their ssh configuration and agent.
      ansible_ssh_extra_args: "-F /dev/null -o IdentityAgent=none",
      command: "true",
      ...more,
    }),
  ]
  const play = (knownHosts: string, more: Record<string, string> = {}) =>
    spawnSync("ansible-playbook", [...playArgs("play.yml", knownHosts, more), "-v"], {
      encoding: "utf8",
      // ssh.yml has to win over the environment of whoever runs a play.
      env: { ...process.env, ANSIBLE_HOST_KEY_CHECKING: "False" },
    })

  it.each(["ssh", "Application Support"])(
    "holds a login to the known hosts file it names, in a folder named %s",
    (folder) => {
      const knownHosts = path.join(dir, folder, "known_hosts")
      const cut = path.join(dir, "Application")
      const record = (name: string) =>
        `[127.0.0.1]:${port} ${publicKey(name)}\n`
      fs.mkdirSync(path.dirname(knownHosts))

      fs.writeFileSync(knownHosts, record("host"))
      fs.writeFileSync(cut, record("other"))
      // Not "failed=0" in the recap, which Ansible prints for a refused login too.
      expect(play(knownHosts)).toMatchObject({ status: 0 })

      fs.writeFileSync(knownHosts, record("other"))
      fs.writeFileSync(cut, record("host"))
      const refused = play(knownHosts)
      expect(refused.status).not.toBe(0)
      expect(refused.stdout + refused.stderr).toContain(
        "Host key verification failed",
      )
      expect(fs.readFileSync(cut, "utf8")).toBe(record("host"))
    },
    60_000,
  )

  // Intent (HOO-1055): "When the CI machine's SSH host key is not the trusted one, resource-k8s-ci
  // deploy stops at once and says the host key was refused, while it still waits through a short SSH
  // outage."
  describe("the deploy's wait for the machine", () => {
    let knownHosts: string
    const waitFor = (seconds: number) => {
      fs.writeFileSync(
        path.join(dir, "wait.yml"),
        JSON.stringify([
          {
            hosts: "all",
            gather_facts: false,
            vars_files: [path.join(__dirname, "..", "ssh.yml")],
            vars: { connection_wait_seconds: seconds },
            tasks: [
              {
                "ansible.builtin.import_tasks": path.join(
                  __dirname,
                  "../deployment/tasks/ssh-login.yml",
                ),
              },
              { "ansible.builtin.raw": "echo signed-in" },
            ],
          },
        ]),
      )
      return withSshSession(
        (ssh) =>
          new Promise<{ status: number | null; output: string }>((resolve) => {
            const child = spawn(
              "ansible-playbook",
              [...playArgs("wait.yml", knownHosts, ssh), "-v"],
              { stdio: ["ignore", "pipe", "pipe"] },
            )
            let output = ""
            child.stdout.on("data", (data) => (output += String(data)))
            child.stderr.on("data", (data) => (output += String(data)))
            child.on("close", (status) => resolve({ status, output }))
          }),
      )
    }
    // Not the test's own look at the port, which sends nothing.
    const connections = () =>
      (
        fs
          .readFileSync(log, "utf8")
          .match(
            /^(Accepted publickey|Connection closed by \S+ port \d+ \[preauth\])/gm,
          ) ?? []
      ).length

    beforeEach(async () => {
      knownHosts = path.join(dir, "known_hosts")
      fs.writeFileSync(knownHosts, `[127.0.0.1]:${port} ${publicKey("host")}\n`)
      if (!sshd) await start()
      fs.writeFileSync(log, "")
    })

    it("signs in over one connection when the key is the trusted one", async () => {
      const { status, output } = await waitFor(360)

      expect(output).toContain("signed-in")
      expect(status).toBe(0)
      expect(connections()).toBe(1)
    }, 60_000)

    it.each([
      {
        trusts: "another key",
        trusted: () => `[127.0.0.1]:${port} ${publicKey("other")}\n`,
        // ssh names the key it was shown only when it has another one to compare.
        named: () =>
          ` ${spawnSync("ssh-keygen", ["-lf", path.join(dir, "host.pub")], { encoding: "utf8" }).stdout.split(" ")[1]}`,
      },
      { trusts: "no key", trusted: () => "", named: () => "" },
    ])(
      "stops after one connection and says the key was refused when $trusts is trusted",
      async ({ trusted, named }) => {
        fs.writeFileSync(knownHosts, trusted())
        const started = Date.now()
        const { status, output } = await waitFor(360)

        expect(Date.now() - started).toBeLessThan(30_000)
        expect(status).toBe(2)
        expect(output.replace(" : ", ": ")).toContain(
          `ssh refused the CI machine's host key${named()}: ${knownHosts} trusts another one, or none, for 127.0.0.1. Nothing was sent to it.`,
        )
        expect(output).toContain("Nothing was sent to it.")
        expect(output).not.toContain("did not answer")
        expect(output).not.toContain("signed-in")
        expect(connections()).toBe(1)
      },
      60_000,
    )

    it("waits through an outage", async () => {
      await stop()
      const waiting = waitFor(360)
      await new Promise((resolve) => setTimeout(resolve, 8_000))
      await start()

      const { status, output } = await waiting
      expect(output).toContain("signed-in")
      expect(status).toBe(0)
    }, 60_000)

    it("says the machine did not answer once the wait is over", async () => {
      await stop()

      const { status, output } = await waitFor(8)

      expect(status).toBe(2)
      expect(output).toContain(
        "did not answer over SSH within 8 seconds. Nothing was changed.",
      )
      expect(output).not.toContain("refused the CI machine's host key")
    }, 60_000)
  })
})
