// The network stops letting the deploying computer reach the guest after a few new SSH
// connections close together, so deploy, refresh, probe and verify together make at most
// three in any two minutes: the goal of the change that added these tests, and the choices
// made in its review to wait for a free slot and to share it over the four targets. These
// run the scripts' plays with the real ssh client against an sshd on this computer, whose
// log counts the connections that arrive.
import { runPlaybook } from "@ha/ansible"
import { isInstalled, needsAnsible } from "@ha/ansible/testing/needs-ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import {
  ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { withGuestSession } from "../../../scripts/guest-session"
import { guestConnection, saveCleanSnapshot } from "../../../scripts/snapshot"
import verify from "../../../scripts/verify"
import { runOnStandIn, temporaryDirectory } from "../../test-support/proxmox"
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

const holding: Array<() => void> = []
afterEach(() => holding.splice(0).forEach((release) => release()))

/**
 * A port that the system gives to no other program until the test ends, also while the
 * sshd on it is stopped: the near end of a connection, which refuses connections. sshd can
 * listen on it all the same, because both set SO_REUSEADDR: sshd by itself, and node for a
 * connection that names its `localAddress`.
 */
const holdPort = async (): Promise<number> => {
  const peer = net.createServer()
  holding.push(() => peer.close())
  await once(peer.listen(0, "127.0.0.1"), "listening")
  const near = net.connect({
    port: (peer.address() as net.AddressInfo).port,
    host: "127.0.0.1",
    localAddress: "127.0.0.1",
  })
  holding.push(() => near.destroy())
  await once(near, "connect")
  return near.localPort!
}

type Vars = Record<string, unknown>

/** Where the installed ansible.windows is, if it is. */
const windowsCollection = (() => {
  const listed = spawnSync(
    "ansible-galaxy",
    ["collection", "list", "ansible.windows", "--format", "json"],
    { encoding: "utf8" },
  )
  if (listed.status !== 0) return undefined
  const [installed] = Object.keys(JSON.parse(listed.stdout))
  return installed && path.join(installed, "ansible/windows")
})()

// win_updates that finds it has to reboot, and reboots as the real one does.
const rebootingAction = `
from ansible.plugins.action import ActionBase
from ansible_collections.ansible.windows.plugins.plugin_utils._reboot import reboot_host

class ActionModule(ActionBase):
    def run(self, tmp=None, task_vars=None):
        return reboot_host(self._task.action, self._connection,
                           reboot_timeout=self._task.args["reboot_timeout"])
`

/** What Windows PowerShell answers the commands of that reboot. */
const powershell = (at: {
  boot: string
  pid: string
  rebooted: string
  sockets: string
  command: string[]
}) => `#!/usr/bin/env python3
import base64, glob, json, os, re, signal, subprocess, sys
at = json.loads(${JSON.stringify(JSON.stringify(at))})
script = base64.b64decode(sys.argv[-1]).decode("utf-16-le")
if "shutdown.exe /r" in script:
    os.kill(int(open(at["pid"]).read()), signal.SIGTERM)
    back = subprocess.Popen(["sh", "-c", 'sleep 10; exec "$0" "$@"', *at["command"]], start_new_session=True,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    open(at["rebooted"], "w").write(str(back.pid))
    boot = int(open(at["boot"]).read()) + 1
    open(at["boot"], "w").write(str(boot))
    print(json.dumps({"rc": 0, "stdout": "", "stderr": ""}), flush=True)
    for socket in glob.glob(open(at["sockets"]).read() + "/*"):
        subprocess.run(["ssh", "-S", socket, "-O", "exit", "guest"], capture_output=True)
elif "success-" in script:
    print(re.search(r"success-[0-9a-f-]+", script).group())
else:
    print(open(at["boot"]).read())
`

// The server is the stand-in Windows: each session gets the stand-ins' environment.
const lab = async () => {
  const dir = temporaryDirectory()
  // The jobs' user is there, as after a deploy, for the probe to run as.
  const guest = windowsGuest({ users: ["ciadmin", "c4-runner"] })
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
  const port = await holdPort()
  const bin = file("bin")
  fs.mkdirSync(bin)
  const environment = { ...guest.env, PATH: process.env.PATH }
  // The account's shell can reset sshd's PATH before running the command.
  fs.writeFileSync(
    file("guest-command"),
    `#!/bin/sh\nPATH="\${0%/*}/bin:$PATH" exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n`,
    { mode: 0o755 },
  )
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
      `ForceCommand "${file("guest-command")}"`,
      `SetEnv ${Object.entries(environment)
        .map(([name, value]) => `"${name}=${value}"`)
        .join(" ")}`,
      "",
    ].join("\n"),
  )
  const command = [SSHD, "-D", "-f", file("sshd_config"), "-E", file("log")]
  let sshd = spawn(command[0], command.slice(1), { stdio: "ignore" })
  const log = () =>
    fs.existsSync(file("log")) ? fs.readFileSync(file("log"), "utf8") : ""
  for (let wait = 0; !log().includes("Server listening"); wait++) {
    if (wait > 100) throw new Error(`sshd did not start: ${log()}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  // This computer's own ssh configuration and agent stay out of it. The configuration
  // names a shared connection, as a user's may, which no run is to use.
  // Keep the run's directory in the master process name without counting the long
  // macOS temporary path against the socket limit.
  const sshCwd = path.dirname(path.dirname(dir))
  const uncheckedSocket = `./${path.relative(sshCwd, file("unchecked"))}`
  fs.writeFileSync(
    file("ssh_config"),
    `ControlPath ${uncheckedSocket}\nIdentitiesOnly yes\nIdentityAgent none\n`,
  )
  fs.writeFileSync(
    file("ssh"),
    `#!/bin/sh\ncd "${sshCwd}" || exit\nexec ssh -F "${file("ssh_config")}" "$@"\n`,
    { mode: 0o755 },
  )
  /** Opens a connection that checked no host key and leaves it open, at the path `ssh_config` names. */
  const openUncheckedConnection = () =>
    execFileSync(
      file("ssh"),
      [
        "-M",
        "-f",
        "-N",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-i",
        file("operator"),
        "-p",
        String(port),
        `${os.userInfo().username}@127.0.0.1`,
      ],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
    )
  const closeUncheckedConnection = () => {
    if (fs.existsSync(file("unchecked"))) {
      spawnSync("ssh", ["-S", uncheckedSocket, "-O", "exit", "guest"], {
        cwd: sshCwd,
      })
    }
  }
  /** Trusts `hostKey` for the guest, as trust-guest.yml records the VM's. */
  const trust = (hostKey: string) =>
    fs.writeFileSync(
      file("known_hosts"),
      `[127.0.0.1]:${port} ${fs.readFileSync(file(`${hostKey}.pub`), "utf8")}`,
    )
  trust("host")

  /**
   * Stops the server, which takes its connections with it, to start again in `seconds`.
   * The plays block this process, so a shell of its own does the waiting.
   */
  const restartAfter = async (seconds: number) => {
    await stop(sshd)
    sshd = spawn("sh", ["-c", `sleep ${seconds}; exec "$0" "$@"`, ...command], {
      stdio: "ignore",
    })
  }
  /**
   * Gives the stand-in win_updates the real reboot of ansible.windows, and the server a
   * PowerShell that answers it. Its shutdown stops the server, which comes back ten seconds
   * later, and ends the connection the command came over.
   */
  const rebootsForUpdates = (collection: string) => {
    const plugins = path.join(
      standInCollection(guest),
      "ansible_collections/ansible/windows/plugins",
    )
    for (const [folder, names] of [
      ["plugin_utils", ["_reboot.py", "_quote.py"]],
    ] as const) {
      fs.mkdirSync(path.join(plugins, folder), { recursive: true })
      for (const name of names) {
        fs.copyFileSync(
          path.join(collection, "plugins", folder, name),
          path.join(plugins, folder, name),
        )
      }
    }
    fs.mkdirSync(path.join(plugins, "action"), { recursive: true })
    fs.writeFileSync(
      path.join(plugins, "action/win_updates.py"),
      rebootingAction,
    )
  }
  fs.writeFileSync(file("boot"), "0")
  fs.writeFileSync(
    path.join(bin, "PowerShell"),
    powershell({
      boot: file("boot"),
      pid: file("sshd.pid"),
      rebooted: file("rebooted.pid"),
      sockets: file("sockets"),
      command,
    }),
    { mode: 0o755 },
  )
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
    if (result.error) throw result.error
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }
  return {
    dir,
    port,
    guest,
    play,
    trust,
    openUncheckedConnection,
    restartAfter,
    rebootsForUpdates,
    boots: () => Number(fs.readFileSync(file("boot"), "utf8")),
    connections: () => log().match(/Connection from /g)?.length ?? 0,
    logins: () => log().match(/Accepted publickey/g)?.length ?? 0,
    stop: async () => {
      closeUncheckedConnection()
      if (fs.existsSync(file("rebooted.pid"))) {
        spawnSync("kill", [
          fs.readFileSync(file("rebooted.pid"), "utf8").trim(),
        ])
      }
      await stop(sshd)
    },
  }
}

const stop = async (server: ChildProcess) => {
  const closed = new Promise((resolve) => server.once("close", resolve))
  server.kill()
  await closed
}

const suite = available ? needsAnsible(describe) : describe.skip
suite("the deploy's SSH connections", () => {
  let server: Awaited<ReturnType<typeof lab>>
  beforeEach(async () => {
    server = await lab()
    jest.mocked(logger.info).mockClear()
    // The count of new connections is kept in the user's home: a new one for each test.
    jest.spyOn(os, "homedir").mockReturnValue(server.dir)
  })
  afterEach(async () => {
    await server.stop()
  })

  const playName = (playbook: string) =>
    path.join(path.basename(path.dirname(playbook)), path.basename(playbook))

  /** Runs `deploy` with `onGuest` in place of the guest play; the node's plays do nothing. */
  const deploy = (onGuest: (playbook: string, vars: Vars) => void) => {
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        if (playName(playbook) === "deployment/deploy.yml") {
          onGuest(playbook, vars ?? {})
        }
      })
    return saveCleanSnapshot(configurationApi, { fromClean: false })
  }

  /** A play of `tasks` alone, with the host key settings the guest plays load. */
  const playOf = (...tasks: string[]) => {
    const play = path.join(server.dir, "play.yml")
    fs.writeFileSync(
      play,
      [
        "- hosts: all",
        "  gather_facts: false",
        `  vars_files: ['${path.join(__dirname, "../../../../k8s-ci/src/ssh.yml")}']`,
        "  tasks:",
        ...tasks.map((line) => `    ${line}`),
        "",
      ].join("\n"),
    )
    return play
  }

  const limitLog = () => path.join(server.dir, ".ssh", "windows-ci-connections")
  // The limit's clock when `connectedAlready` last wrote its log.
  let seeded = 0

  // The count in the script's log, as if other runs had connected `seconds` ago.
  const connectedAlready = (count: number, seconds: number) => {
    const now = Number(
      execFileSync("python3", [
        "-c",
        "import time; print(time.clock_gettime(time.CLOCK_MONOTONIC))",
      ]),
    )
    seeded = now
    fs.mkdirSync(path.dirname(limitLog()), { recursive: true })
    fs.writeFileSync(limitLog(), `${now - seconds}\n`.repeat(count))
  }
  // The times of the connections since, refused ones too, which sshd never sees.
  const counted = () =>
    fs
      .readFileSync(limitLog(), "utf8")
      .trim()
      .split("\n")
      .map(Number)
      .filter((at) => at > seeded)

  test("sets up the guest over at most three connections, none before the play", async () => {
    let started = { status: null as number | null, output: "" }
    let beforePlay = -1
    let deployed = { status: null as number | null, output: "" }
    const knownHosts = path.join(server.dir, "started_known_hosts")
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        if (playName(playbook) === "deployment/start.yml") {
          started = runOnStandIn(
            playbook,
            {},
            {
              ...vars,
              guest_ip: "127.0.0.1",
              guest_port: server.port,
              known_hosts_file: knownHosts,
            },
          )
        }
        if (playName(playbook) === "deployment/deploy.yml") {
          beforePlay = server.connections()
          deployed = server.play(playbook, vars ?? {})
        }
      })

    await saveCleanSnapshot(configurationApi, { fromClean: false })

    expect(started).toMatchObject({ status: 0 })
    expect(fs.readFileSync(knownHosts, "utf8")).toContain("IGuest")
    expect(beforePlay).toBe(0)
    expect(deployed).toMatchObject({ status: 0 })
    expect(server.connections()).toBeGreaterThan(0)
    expect(server.connections()).toBeLessThanOrEqual(3)
  }, 300_000)

  test("waits for a free slot to reconnect after a lost connection", async () => {
    // One of the three is taken until twenty seconds from now, past ssh's ConnectTimeout.
    connectedAlready(1, 100)
    // Each pass closes the shared connection it ran on, so the next needs a new one.
    const play = playOf(
      "- ansible.builtin.include_tasks: pass.yml",
      "  loop: '{{ range(3) | list }}'",
    )
    fs.writeFileSync(
      path.join(server.dir, "pass.yml"),
      [
        "- ansible.builtin.raw: 'true'",
        // A lookup runs on this computer; a delegated task would go over SSH.
        "- ansible.builtin.set_fact:",
        "    closed: >-",
        "      {{ lookup('ansible.builtin.pipe', 'for socket in \"' ~ (ssh_control_path | dirname) ~ '\"/*;",
        '      do [ ! -S "$socket" ] || ssh -S "$socket" -O exit guest; done 2>&1\') }}',
        "",
      ].join("\n"),
    )
    let run = { status: null as number | null, output: "" }
    const began = Date.now()

    await deploy((_playbook, vars) => {
      run = server.play(play, vars)
    })

    expect(run).toMatchObject({ status: 0 })
    expect(server.connections()).toBe(3)
    // ssh and Ansible show the operator nothing of the wait, so the script does.
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/^Waiting \d+ s for a free slot/),
    )
    expect(Date.now() - began).toBeGreaterThan(19_000)
  }, 120_000)

  test("deploy and then verify count their connections together", async () => {
    // One of the three is taken until ninety seconds from now, longer than a deploy takes.
    connectedAlready(1, 30)
    let deployed = { status: null as number | null, output: "" }
    let checked = { status: null as number | null, output: "" }
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        if (playName(playbook) === "deployment/deploy.yml") {
          deployed = server.play(playbook, vars ?? {})
        }
        if (playName(playbook) === "deployment/verify.yml") {
          checked = server.play(playbook, vars ?? {})
        }
      })
    await saveCleanSnapshot(configurationApi, { fromClean: false })
    await verify(configurationApi)

    expect(deployed).toMatchObject({ status: 0 })
    // The deploy's ssh and verify's check of the port fill the limit, so verify's ssh waits.
    expect(checked.output).toContain("PASS - activated")
    expect(server.connections()).toBe(3)
    expect(counted()).toHaveLength(3)
    expect(counted()[2]).toBeGreaterThan(seeded + 90)
  }, 300_000)

  // Without the real collection there is no real reboot to run. Where ansible-playbook is
  // missing too, this stays a test, so that it fails with the rest of the block.
  const onlyCollectionMissing = !windowsCollection && isInstalled()
  ;(onlyCollectionMissing ? test.skip : test)(
    "refresh waits out a full limit at startup and at Windows Update's reboot",
    async () => {
      // Two of the three are taken until ninety seconds from now, past the second try.
      connectedAlready(2, 30)
      await server.restartAfter(5)
      const sockets = path.join(server.dir, "sockets")
      let deployed = { status: null as number | null, output: "" }
      jest
        .mocked(runPlaybook)
        .mockImplementation(async (playbook, _hosts, vars) => {
          if (playName(playbook) === "deployment/deploy.yml") {
            fs.writeFileSync(
              sockets,
              path.dirname(String(vars?.ssh_control_path)),
            )
            server.rebootsForUpdates(windowsCollection as string)
            deployed = server.play(playbook, vars ?? {})
          }
        })

      await saveCleanSnapshot(configurationApi, { fromClean: true })

      if (deployed.status !== 0) {
        throw new Error(
          `Refresh play exited with ${deployed.status}:\n${deployed.output}`,
        )
      }
      expect(server.boots()).toBe(1)
      // The count drops what has expired: by the end, the first try, refused just after
      // `seeded`, is gone.
      const [startup, refused, back] = counted()
      // At startup the second try waited for the slots taken before.
      expect(startup).toBeGreaterThan(seeded + 90)
      // At the reboot the third connection was refused, and the next waited for the first.
      expect(refused).toBeLessThan(seeded + 120)
      expect(back).toBeGreaterThan(seeded + 120)
      expect(counted()).toHaveLength(3)
      const waits = jest
        .mocked(logger.info)
        .mock.calls.filter(([line]) => /for a free slot/.test(String(line)))
      expect(waits).toHaveLength(2)
    },
    600_000,
  )

  test("probe.yml keeps what the guest saw on this computer, over the shared connection", async () => {
    fs.mkdirSync(server.guest.runnerRoot, { recursive: true })
    const observed = path.join(server.dir, "observed.json")
    const listener = net.createServer()
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    )
    const { port } = listener.address() as net.AddressInfo
    const target = { address: "127.0.0.1", port }
    let run = { status: null as number | null, output: "" }

    try {
      await withGuestSession(async (session) => {
        run = server.play(path.join(__dirname, "../../reset/probe.yml"), {
          ...guestConnection,
          ...session,
          observed_file: observed,
          probe_request: JSON.stringify({
            targets: [target],
            public: target,
            github: target,
          }),
        })
      })
    } finally {
      listener.close()
    }

    expect(run).toMatchObject({ status: 0 })
    expect(JSON.parse(fs.readFileSync(observed, "utf8"))).toMatchObject({
      public: "open",
    })
    expect(fs.statSync(observed).mode & 0o777).toBe(0o600)
    expect(server.connections()).toBeLessThanOrEqual(3)
  }, 240_000)

  test("runs nothing on a guest whose host key is not the trusted one", async () => {
    server.openUncheckedConnection()
    expect(fs.statSync(path.join(server.dir, "unchecked")).isSocket()).toBe(
      true,
    )
    server.trust("another_host")
    const marker = path.join(server.dir, "ran")
    let run = { status: null as number | null, output: "" }
    let sockets = ""

    await deploy((_playbook, vars) => {
      sockets = path.dirname(String(vars.ssh_control_path))
      run = server.play(
        playOf(`- ansible.builtin.raw: touch '${marker}'`),
        vars,
      )
    })

    expect(run.output).toContain("REMOTE HOST IDENTIFICATION HAS CHANGED")
    expect(run.status).not.toBe(0)
    expect(fs.existsSync(marker)).toBe(false)
    // The unchecked connection's login alone.
    expect(server.logins()).toBe(1)
    expect(fs.existsSync(sockets)).toBe(false)
  }, 120_000)
})
