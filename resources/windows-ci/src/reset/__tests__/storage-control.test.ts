import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { storageControl, storageTarget } from "../../../scripts/storage-control"
import { cleanUp, temporaryDirectory } from "../../test-support/proxmox"

// HOO-1506: "require matching, timed k8s-main storage controls around its own observation before
// it reports a pass", "fail closed" and "Print no address"; and the user's choice in review, "a
// storage-only login" that runs one fixed command.
// infrastructure/base/arc's test owns what probe.py then accepts.

const run = (
  program: string,
  args: string[],
  input?: string,
): { status: number | null; stdout: string; stderr: string } =>
  // Named, because under Jest a child without it gets the environment the test run started with.
  spawnSync(program, args, {
    input,
    encoding: "utf8",
    timeout: 180_000,
    env: process.env,
  })
const made = (program: string, args: string[], input?: string): string => {
  const done = run(program, args, input)
  expect({ program, status: done.status, stderr: done.stderr }).toEqual(
    expect.objectContaining({ status: 0 }),
  )
  return done.stdout.trim()
}

const holding: Array<() => void> = []
const before = { ...process.env }
afterAll(() => {
  process.env = before
  holding.reverse().forEach((release) => release())
})
afterAll(cleanUp)

// The login's key and sshd are Linux's, and the container is reached by its own address.
;(process.platform === "linux" ? test : test.skip)(
  "the storage check's login runs its one check and nothing else, and names no host",
  async () => {
    const folder = temporaryDirectory()
    const file = (name: string) => path.join(folder, name)
    const image = `windows-ci-storage-login-test-${process.pid}`
    made("docker", [
      "build",
      "--quiet",
      "--tag",
      image,
      "--file",
      path.join(__dirname, "Dockerfile.storage"),
      __dirname,
    ])
    // A network with no route to any real machine.
    const network = made("docker", ["network", "create", "--internal", image])
    holding.push(() => run("docker", ["network", "rm", network]))
    // NET_ADMIN to hold the stand-in storage address itself.
    const container = made("docker", [
      "run",
      "--detach",
      "--rm",
      "--network",
      network,
      "--cap-add",
      "NET_ADMIN",
      image,
      "/usr/sbin/sshd",
      "-D",
      "-e",
    ])
    holding.push(() => run("docker", ["rm", "--force", container]))
    const inside = (script: string) =>
      made("docker", ["exec", "--interactive", container, "sh", "-s"], script)
    // `docker run --detach` returns before sshd listens.
    made(
      "docker",
      ["exec", "--interactive", container, "python3", "-", "127.0.0.1"],
      fs.readFileSync(
        path.join(__dirname, "../../../../../scripts/tests/wait-for-sshd.py"),
        "utf8",
      ),
    )
    const address = made("docker", [
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      container,
    ])
    const subnet = made("docker", [
      "network",
      "inspect",
      "--format",
      "{{(index .IPAM.Config 0).Subnet}}",
      network,
    ])

    for (const name of ["login", "other"]) {
      made("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file(name)])
    }
    const agent = spawn("ssh-agent", ["-D", "-a", file("agent.sock")], {
      env: process.env,
      stdio: ["ignore", "pipe", "ignore"],
    })
    holding.push(() => agent.kill())
    await once(agent.stdout, "data")
    process.env.SSH_AUTH_SOCK = file("agent.sock")
    made("ssh-add", ["-q", file("login")])
    made("ssh-add", ["-q", file("other")])

    // The install, as the setup command makes it.
    const login = path.join(__dirname, "storage_login.py")
    const publicKey = fs
      .readFileSync(file("login.pub"), "utf8")
      .split(" ")
      .slice(0, 2)
      .join(" ")
    // A documentation address stands in for the storage NAS.
    const [nas, port] = ["192.0.2.10", "3260"]
    expect(
      inside(
        made("python3", [login, "prepare", storageTarget(), `${nas}:${port}`]),
      ),
    ).toMatch(/READY$/)
    expect(
      inside(made("python3", [login, "authorize", subnet, publicKey])),
    ).toMatch(/ADDED$/)

    inside(`ip addr add ${nas}/32 dev lo`)
    made("docker", [
      "exec",
      "--detach",
      container,
      "sh",
      "-c",
      `echo $$ > /run/listener.pid; exec python3 -c 'import socket,time; s=socket.create_server(("${nas}",${port})); time.sleep(3600)'`,
    ])
    inside(
      `for i in $(seq 100); do python3 -c 'import socket; socket.create_connection(("${nas}",${port}),1)' && exit 0; sleep 0.1; done; exit 1`,
    )

    const hostKey = inside("cat /etc/ssh/ssh_host_ed25519_key.pub")
    const known = (key: string) => {
      fs.writeFileSync(
        file("known_hosts"),
        `${address} ${key.split(" ").slice(0, 2).join(" ")}\n`,
      )
    }
    known(hostKey)
    process.env.HOME_OPS_KNOWN_HOSTS = file("known_hosts")
    process.env.HOME_OPS_CONTROL_IDENTITY = file("login.pub")
    fs.writeFileSync(
      file("targets.json"),
      JSON.stringify({
        home_ranges: [`${nas}/32`],
        router_addresses: ["192.0.2.1"],
        forwards: [],
        targets: [
          { kind: "home", address: nas, port: Number(port) },
          { kind: "router", address: "192.0.2.1", port: 443 },
        ],
        public: { address: "1.1.1.1", port: 443 },
      }),
    )
    const control = () =>
      storageControl(address, {
        phase: "control-before",
        run: "this-run",
        inventory: file("targets.json"),
        out: file("record.json"),
      })
    const refused = () => {
      fs.rmSync(file("record.json"), { force: true })
      expect(control).toThrow(
        /^The storage control-before from k8s-main failed\. Isolation is not proven\.$/,
      )
      expect(fs.existsSync(file("record.json"))).toBe(false)
      // What the step under it says of the same request, which storageControl keeps to itself.
      const said = run(
        "python3",
        [
          "-B",
          path.join(
            __dirname,
            "../../../../../infrastructure/base/arc/isolation-job/storage_control.py",
          ),
        ],
        JSON.stringify({
          address,
          phase: "control-before",
          run: "this-run",
          inventory: fs.readFileSync(file("targets.json")).toString("base64"),
        }),
      )
      expect(said.status).toBe(1)
      expect(said.stdout).toBe("")
      expect(said.stderr).not.toContain(address)
      expect(said.stderr).not.toContain(nas)
    }

    // Another command gets the check's own answer to no request, never its output.
    const asked = run("ssh", [
      "-F",
      "/dev/null",
      "-o",
      `UserKnownHostsFile=${file("known_hosts")}`,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      file("login.pub"),
      `storage-check@${address}`,
      "cat /etc/passwd",
    ])
    expect(asked.stdout).toBe('{"ok": false}\n')

    control()
    expect(JSON.parse(fs.readFileSync(file("record.json"), "utf8"))).toEqual(
      expect.objectContaining({
        phase: "storage-before",
        session: "this-run",
        // Only the storage target: the other computer cannot speak for the rest.
        targets: ["open", null],
      }),
    )

    process.env.HOME_OPS_CONTROL_IDENTITY = file("other.pub")
    refused() // a key the account does not take
    process.env.HOME_OPS_CONTROL_IDENTITY = file("login.pub")

    known(fs.readFileSync(file("other.pub"), "utf8"))
    refused() // another host key than the saved one
    known(hostKey)

    delete process.env.SSH_AUTH_SOCK
    refused() // no agent holds the key
    process.env.SSH_AUTH_SOCK = file("agent.sock")

    inside("kill $(cat /run/listener.pid)")
    refused() // the target does not answer
  },
  600_000,
)
