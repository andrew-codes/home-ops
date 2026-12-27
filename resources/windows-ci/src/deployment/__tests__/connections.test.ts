// The network stops letting the deploying computer reach the guest after a few new SSH
// connections close together, so a deploy makes at most three in any two minutes: the
// goal of the change that added them. These run the deploy script's guest play with the real ssh client against an
// sshd on this computer, whose log counts the connections that arrive.
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { saveCleanSnapshot } from "../../../scripts/snapshot"
import { temporaryDirectory } from "../../test-support/proxmox"
import {
  hasPwsh,
  standInCollection,
  windowsGuest,
} from "../../test-support/windows"

jest.mock("@ha/ansible", () => ({
  ensureCollection: jest.fn(),
  runPlaybook: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const SSHD = "/usr/sbin/sshd"
const available = hasPwsh && spawnSync(SSHD, ["-V"]).error === undefined

// Documentation addresses, standing in for the node's.
const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.12",
  "pve-next/host": "192.0.2.11",
}
const configurationApi = {
  get: async (name: string) => values[name],
} as unknown as ConfigurationApi<Configuration>

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

type Vars = Record<string, unknown>

// The server is the stand-in Windows: each session gets the stand-ins' environment.
const lab = async () => {
  const dir = temporaryDirectory()
  const guest = windowsGuest()
  const file = (name: string) => path.join(dir, name)
  const keygen = (name: string) =>
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      file(name),
    ])
  keygen("host")
  keygen("operator")
  keygen("another_host")
  const port = await freePort()
  const environment = { ...guest.env, PATH: process.env.PATH }
  fs.writeFileSync(
    file("sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey "${file("host")}"`,
      `AuthorizedKeysFile "${file("operator.pub")}"`,
      "PasswordAuthentication no",
      "UsePAM no",
      "StrictModes no",
      "LogLevel VERBOSE",
      `PidFile "${file("sshd.pid")}"`,
      `SetEnv ${Object.entries(environment)
        .map(([name, value]) => `"${name}=${value}"`)
        .join(" ")}`,
      "",
    ].join("\n"),
  )
  const sshd = spawn(
    SSHD,
    ["-D", "-f", file("sshd_config"), "-E", file("log")],
    {
      stdio: "ignore",
    },
  )
  const log = () =>
    fs.existsSync(file("log")) ? fs.readFileSync(file("log"), "utf8") : ""
  for (let wait = 0; !log().includes("Server listening"); wait++) {
    if (wait > 100) throw new Error(`sshd did not start: ${log()}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  // This computer's own ssh configuration and agent stay out of it.
  fs.writeFileSync(
    file("ssh"),
    `#!/bin/sh\nexec ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none "$@"\n`,
    { mode: 0o755 },
  )
  /** Trusts `hostKey` for the guest, as trust-guest.yml records the VM's. */
  const trust = (hostKey: string) =>
    fs.writeFileSync(
      file("known_hosts"),
      `[127.0.0.1]:${port} ${fs.readFileSync(file(`${hostKey}.pub`), "utf8")}`,
    )
  trust("host")

  /** Runs `playbook` on the guest with the script's `vars`, pointed at this sshd. */
  const play = (playbook: string, vars: Vars) => {
    const result = spawnSync(
      "ansible-playbook",
      [
        "-i",
        "127.0.0.1,",
        playbook,
        "-e",
        JSON.stringify({
          ...vars,
          // sshd here runs a POSIX shell, and the stand-in modules are Python.
          ansible_shell_type: "sh",
          ansible_python_interpreter: "/usr/bin/python3",
          ansible_port: port,
          ansible_user: os.userInfo().username,
          ansible_ssh_private_key_file: file("operator"),
          ansible_ssh_executable: file("ssh"),
          known_hosts_file: file("known_hosts"),
          runner_root: guest.runnerRoot,
        }),
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 240_000,
        env: {
          ...process.env,
          ANSIBLE_COLLECTIONS_PATH: standInCollection(guest),
          ANSIBLE_HOME: path.join(guest.root, "ansible"),
          ANSIBLE_LOCAL_TEMP: path.join(guest.root, "ansible-tmp"),
          ANSIBLE_NOCOLOR: "1",
        },
      },
    )
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }
  return {
    dir,
    guest,
    play,
    trust,
    connections: () => log().match(/Connection from /g)?.length ?? 0,
    logins: () => log().match(/Accepted publickey/g)?.length ?? 0,
    stop: () => stop(sshd),
  }
}

const stop = async (server: ChildProcess) => {
  const closed = new Promise((resolve) => server.once("close", resolve))
  server.kill()
  await closed
}

;(available ? describe : describe.skip)("the deploy's SSH connections", () => {
  let server: Awaited<ReturnType<typeof lab>>
  beforeEach(async () => {
    server = await lab()
  })
  afterEach(async () => {
    await server.stop()
  })

  /** Runs `deploy` with `onGuest` in place of the guest play; the node's plays do nothing. */
  const deploy = (onGuest: (playbook: string, vars: Vars) => void) => {
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        if (path.basename(playbook) === "deploy.yml")
          onGuest(playbook, vars ?? {})
      })
    return saveCleanSnapshot(configurationApi, { fromClean: false })
  }

  test("sets up the guest over at most three connections", async () => {
    let run = { status: null as number | null, output: "" }

    await deploy((playbook, vars) => {
      run = server.play(playbook, vars)
    })

    expect(run).toMatchObject({ status: 0 })
    expect(server.connections()).toBeGreaterThan(0)
    expect(server.connections()).toBeLessThanOrEqual(3)
  }, 300_000)

  /** A play of `task` alone, with the host key settings deploy.yml loads. */
  const playOf = (...task: string[]) => {
    const play = path.join(server.dir, "play.yml")
    fs.writeFileSync(
      play,
      [
        "- hosts: all",
        "  gather_facts: false",
        `  vars_files: ['${path.join(__dirname, "../../../../k8s-ci/src/ssh.yml")}']`,
        "  tasks:",
        ...task.map((line) => `    ${line}`),
        "",
      ].join("\n"),
    )
    return play
  }

  test("opens no more than three when the connection keeps being lost", async () => {
    // Each pass ends the connection it runs on, so the next has to open another.
    const play = playOf(
      "- ansible.builtin.raw: kill $PPID $(ps -o ppid= -p $PPID)",
      "  ignore_unreachable: true",
      "  failed_when: false",
      "  loop: '{{ range(8) | list }}'",
    )

    await deploy((_playbook, vars) => {
      server.play(play, vars)
    })

    expect(server.connections()).toBe(3)
  }, 120_000)

  test("runs nothing on a guest whose host key is not the trusted one", async () => {
    server.trust("another_host")
    let run = { status: null as number | null, output: "" }

    await deploy((_playbook, vars) => {
      run = server.play(playOf("- ansible.builtin.raw: 'true'"), vars)
    })

    expect(run.output).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED")
    expect(server.logins()).toBe(0)
  }, 120_000)
})
