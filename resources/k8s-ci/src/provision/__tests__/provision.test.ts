import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

// Every login checks the host key, so the play records the key the guest agent
// reports and no other.
const playbook = path.join(__dirname, "..", "provision.yml")
const tmpDirs: string[] = []
let ssh: net.Server
let sshPort: number

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// Disposable keys made with ssh-keygen; the private halves were discarded.
const firstKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto"
const rebuiltKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ"

// `qm guest exec` prints what the guest agent answered, as JSON.
const guestExec = (exitcode: number, out?: string) =>
  JSON.stringify({
    exitcode,
    exited: 1,
    ...(out === undefined ? {} : { "out-data": out }),
  })

// Runs the playbook without blocking, so the stand-in SSH port can answer.
const run = async (dir: string, answer: string) => {
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(dir, "answer.json"), answer)
  fs.writeFileSync(
    path.join(bin, "qm"),
    `#!/bin/sh\n[ "$1 $2" = "guest exec" ] && cat "${dir}/answer.json"\nexit 0\n`,
    { mode: 0o755 },
  )
  const child = spawn(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      playbook,
      "-e",
      JSON.stringify({
        ansible_connection: "local",
        ansible_become: "false",
        vm_id: "30200",
        guest_ip: "127.0.0.1",
        guest_port: sshPort,
        known_hosts_file: path.join(dir, "ssh", "known_hosts"),
      }),
    ],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_LOCALHOST_WARNING: "False",
      },
    },
  )
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  child.stderr.on("data", (chunk) => (output += chunk))
  const status = await new Promise((resolve) => child.on("close", resolve))
  return { status, output }
}

const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-ci-provision-"))
  tmpDirs.push(dir)
  return dir
}

// ssh-keygen reads the file as ssh does, hashed entries included.
const trusted = (dir: string) =>
  spawnSync(
    "ssh-keygen",
    ["-F", "127.0.0.1", "-f", path.join(dir, "ssh", "known_hosts")],
    { encoding: "utf8" },
  )
    .stdout.split("\n")
    .filter((line) => line && !line.startsWith("#"))

needsAnsible(describe)("provision.yml", () => {
  beforeAll(async () => {
    ssh = net.createServer((socket) => {
      // Ansible's wait_for hangs up without reading the banner. On macOS that can
      // reset the connection, and a socket error nobody handles fails the test.
      socket.on("error", () => socket.destroy())
      socket.end("SSH-2.0-stand-in\r\n")
    })
    await new Promise<void>((resolve) => ssh.listen(0, "127.0.0.1", resolve))
    sshPort = (ssh.address() as net.AddressInfo).port
  })

  afterAll(() => {
    ssh.close()
  })

  it("trusts the key the guest agent reports, and the new one after a rebuild", async () => {
    const dir = tmpDir()

    const first = await run(dir, guestExec(0, `${firstKey} root@k8s-ci\n`))
    expect(first.output).toContain("failed=0")
    expect(trusted(dir)).toEqual([`127.0.0.1 ${firstKey}`])

    const rebuilt = await run(dir, guestExec(0, `${rebuiltKey} root@k8s-ci\n`))
    expect(rebuilt.output).toContain("failed=0")
    expect(trusted(dir)).toEqual([`127.0.0.1 ${rebuiltKey}`])
  }, 60000)

  it.each([
    ["the command in the guest failed", guestExec(1)],
    ["the answer holds no key", guestExec(0, "cat: no such file\n")],
  ])(
    "trusts nothing when %s",
    async (_case, answer) => {
      const dir = tmpDir()

      const result = await run(dir, answer)

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("no SSH host key")
      expect(fs.existsSync(path.join(dir, "ssh", "known_hosts"))).toBe(false)
    },
    60000,
  )
})
