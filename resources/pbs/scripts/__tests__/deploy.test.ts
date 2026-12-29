import { runPlaybook } from "@ha/ansible"
import {
  onePasswordConfiguration,
  toOnePasswordReference,
} from "@ha/configuration-1password"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { withSshPublicKeyIdentities } from "@ha/ssh-public-keys"
import childProcess, {
  execFileSync,
  spawnSync,
  type ChildProcess,
} from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
// The sign-in itself, against a real sshd, is tested in @ha/ssh-public-keys. Here the stand-in records what
// the deploy asks it for, and answers that a key was accepted.
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  withSshPublicKeyIdentities: jest.fn(),
}))

const PASSWORD = `login pa$$word 'q"$(touch x){{ 7*7 }}`
const BACKUP_PASSWORD = `backup pa$$word 'q"{{ 7*7 }}`
const NUT_PASSWORD = `nut pa$$word 'q"{{ 7*7 }}`
// A disposable key made with ssh-keygen; the private half was discarded.
const ANDREW_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's laptop {{ x }}"
// A second disposable key made with ssh-keygen; the private half was discarded.
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEmQlTo2aMr8BjiMuJfbIkQj6AT4cPdFHHmSDpnMFHcU"
// A third disposable key; the private half was discarded.
const FIRSTMATE_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGrA+WZ67ijH3zGgJZTlZuezOqGvT6qn4plZP0pbY+Fb"
const SECRETS = [PASSWORD, BACKUP_PASSWORD, NUT_PASSWORD, ANDREW_KEY]

const values: Record<string, string> = {
  "pbs/ip": "10.2.0.50",
  "pbs/username": "root",
  "pbs/password": PASSWORD,
  "pbs/backup-username": "backup",
  "pbs/backup-password": BACKUP_PASSWORD,
  "k8s/ip": "10.2.0.10",
  "andrew-mbp/public-key": ANDREW_KEY,
  "truenas/ip": "10.2.0.20",
  "nut/monitor-username": "monitor",
  "nut/monitor-password": NUT_PASSWORD,
  "pbs/ssh-host-key": `${HOST_KEY} root@pbs`,
  "pbs-firstmate-ssh/public key": FIRSTMATE_KEY,
}

const configurationApi = () =>
  ({
    get: jest.fn(async (name: string) => {
      // The real provider serves only the names on its list.
      const listed: ReadonlyArray<string> = onePasswordConfiguration.getNames()
      const value = listed.includes(name) ? values[name] : undefined
      if (value === undefined) {
        throw new Error(`item ${name} not found`)
      }
      return value
    }),
  }) as unknown as ConfigurationApi<Configuration>

beforeEach(() => {
  ;(withSshPublicKeyIdentities as jest.Mock).mockImplementation(
    async (_keys, _methods, use) =>
      use(async () => ({
        found: true,
        ansibleVars: { ansible_ssh_common_args: "-o StandIn=accepted" },
      })),
  )
  delete process.env.PBS_ENABLE_NUT
  delete process.env.PBS_REQUIRE_HOST_KEY
})

// Every file in the project, except these tests, which spell the values out.
const projectFiles = (directory = path.join(__dirname, "..", "..")): string[] =>
  fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      return ["__tests__", "node_modules"].includes(entry.name)
        ? []
        : projectFiles(full)
    }
    return entry.isFile() ? [full] : []
  })

describe("deploy", () => {
  // Intent: "move pbs:deploy from password to key".
  it("runs the playbook on the PBS host over a key sign-in, with Andrew's key or firstmate's", async () => {
    const api = configurationApi()

    await deploy(api)

    const [keys, methods, , where] = (withSshPublicKeyIdentities as jest.Mock)
      .mock.calls[0]
    expect(keys).toEqual([ANDREW_KEY, FIRSTMATE_KEY])
    expect(methods).toBe("publickey")
    expect(where).toEqual({ destination: "root@10.2.0.50" })
    const [playbook, hosts, vars, privateKey] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(playbook).toBe(path.join(__dirname, "..", "deploy.yml"))
    expect(hosts).toEqual(["10.2.0.50"])
    expect(privateKey).toBeUndefined()
    expect(vars).toEqual({
      ansible_user: "root",
      ansible_ssh_common_args: "-o StandIn=accepted",
      pbs_backup_username: "backup",
      observability_host: "10.2.0.10",
      pbs_nut_enabled: false,
    })
    const read = (api.get as jest.Mock).mock.calls.map(([name]) => name)
    expect(read).not.toContain("pbs/password")
  })

  it("deploys with Andrew's key alone before firstmate's is saved", async () => {
    const api = configurationApi()
    ;(api.get as jest.Mock).mockImplementation(async (name: string) => {
      if (name === "pbs-firstmate-ssh/public key") {
        throw new Error(`item ${name} not found`)
      }
      return values[name]
    })

    await deploy(api)

    expect((withSshPublicKeyIdentities as jest.Mock).mock.calls[0][0]).toEqual([
      ANDREW_KEY,
    ])
    expect(runPlaybook).toHaveBeenCalledTimes(1)
  })

  it("hands the backup password and Andrew's key to the play only as secret variables", async () => {
    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      pbs_backup_password: BACKUP_PASSWORD,
      andrew_ssh_public_key: ANDREW_KEY,
    })
    for (const secret of SECRETS) {
      expect(JSON.stringify(vars)).not.toContain(secret)
    }
  })

  // Intent: standing direction d-bazooo, "it sends a signing request first (ssh-keygen -Y sign with that
  // key's public half), so 1Password shows its approval prompt at once".
  const withSigningAgent = async (
    answer: number,
    run: (key: string, log: string) => Promise<void>,
  ) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pbs-agent-"))
    const socket = path.join(folder, "agent")
    const before = { ...process.env }
    const agent = execFileSync("ssh-agent", ["-s", "-a", socket], {
      encoding: "utf8",
    })
    // A child of this test sees jest's copy of the environment only when it is handed over.
    const child = () => ({ env: process.env })
    const pid = /SSH_AGENT_PID=(\d+)/.exec(agent)![1]!
    try {
      const file = path.join(folder, "andrew")
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file])
      process.env.SSH_AUTH_SOCK = socket
      execFileSync("ssh-add", ["-q", file], child())
      const key = fs.readFileSync(`${file}.pub`, "utf8").trim()
      const log = path.join(folder, "signed")
      const real = execFileSync("sh", ["-c", "command -v ssh-keygen"], {
        encoding: "utf8",
      }).trim()
      // As 1Password answers a request that nobody approves, when `answer` is not 0.
      fs.writeFileSync(
        path.join(folder, "ssh-keygen"),
        `#!/bin/sh\necho "$*" >> '${log}'\n[ ${answer} -eq 0 ] || exit ${answer}\nexec ${real} "$@"\n`,
        { mode: 0o755 },
      )
      process.env.PATH = `${folder}${path.delimiter}${process.env.PATH}`
      await run(key, log)
    } finally {
      process.env = before
      process.kill(Number(pid))
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }

  it("asks the agent for a signature by Andrew's key before the sign-in", async () => {
    await withSigningAgent(0, async (key, log) => {
      let signedBeforeSignIn = ""
      ;(withSshPublicKeyIdentities as jest.Mock).mockImplementationOnce(
        async (_keys, _methods, use) =>
          use(async () => {
            signedBeforeSignIn = fs.readFileSync(log, "utf8")
            return { found: true, ansibleVars: {} }
          }),
      )

      await deploy(withField("andrew-mbp/public-key", key))

      expect(signedBeforeSignIn).toMatch(/^-Y sign -f \S+ -n home-ops$/m)
    })
  })

  // Intent: the same direction; a sign-in that nobody approved would only time out.
  it("stops before any sign-in when the signing request is not approved", async () => {
    await withSigningAgent(1, async (key) => {
      const signIn = jest.fn(async () => ({ found: true, ansibleVars: {} }))
      ;(withSshPublicKeyIdentities as jest.Mock).mockImplementationOnce(
        async (_keys, _methods, use) => use(signIn),
      )

      await expect(
        deploy(withField("andrew-mbp/public-key", key)),
      ).rejects.toThrow("signing request was not approved")

      expect(signIn).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
    })
  })

  // Intent: a refused request is reported in the deploy's own words even when ssh-keygen exits before it reads
  // its input, and no other error is hidden ("write EPIPE" in CI run 52561420696, where the exit came first by
  // chance).
  const untilExited = ({ pid }: ChildProcess) => {
    // An exited child stays a zombie until this process, which waits here, returns to its event loop. So only
    // that state proves the exit, and a ps that finds no such process failed.
    const wait = `while state=$(ps -o stat= -p ${pid}); do case $state in Z*) exit 0 ;; esac; done; exit 1`
    if (spawnSync("sh", ["-c", wait], { timeout: 3_000 }).status !== 0) {
      throw new Error("ssh-keygen was not seen to exit")
    }
  }
  const failTheWrite = ({ stdin }: ChildProcess) =>
    stdin!.destroy(Object.assign(new Error("write EIO"), { code: "EIO" }))
  it.each([
    [
      "the refusal when ssh-keygen exits before it reads its input",
      untilExited,
      "signing request was not approved",
    ],
    ["any other error of writing that input", failTheWrite, "write EIO"],
  ])("reports %s", async (_case, beforeTheWrite, why) => {
    const { execFile } = childProcess
    let signer: ChildProcess | undefined
    const started = jest.spyOn(childProcess, "execFile").mockImplementation(((
      ...args: Parameters<typeof execFile>
    ) => {
      const child = execFile(...args)
      if (args[0] === "ssh-keygen") {
        signer = child
        beforeTheWrite(child)
      }
      return child
    }) as typeof execFile)
    try {
      await withSigningAgent(1, async (key) => {
        await expect(
          deploy(withField("andrew-mbp/public-key", key)),
        ).rejects.toThrow(why)
      })
    } finally {
      // One that is still running would keep Jest from ending.
      signer?.kill("SIGKILL")
      started.mockRestore()
    }
  })

  it("stops before the play when no key is accepted", async () => {
    ;(withSshPublicKeyIdentities as jest.Mock).mockImplementationOnce(
      async (_keys, _methods, use) =>
        use(async () => ({ found: false, ansibleVars: {} })),
    )

    await expect(deploy(configurationApi())).rejects.toThrow(
      "accepted none of the keys",
    )

    expect(runPlaybook).not.toHaveBeenCalled()
  })

  const withField = (field: string, value: string) => {
    const api = configurationApi()
    ;(api.get as jest.Mock).mockImplementation(async (name: string) =>
      name === field ? value : values[name],
    )
    return api
  }

  // Intent: the play writes to the machine before it installs the key, so a field that is not one usable
  // public key stops the deploy first (reviews of 55c7ec002 and 265d850c2, pbs-public-key-preflight).
  const KEY_DATA = ANDREW_KEY.split(" ")[1]!
  it.each([
    ["empty", "", "holds no public key"],
    ["a fingerprint", "SHA256:abc", "not an OpenSSH public key"],
    [
      "two lines of keys",
      `${ANDREW_KEY}\n${HOST_KEY}`,
      "more than one public key",
    ],
    [
      "two keys folded onto a line",
      `${ANDREW_KEY} ${HOST_KEY}`,
      "run together",
    ],
    [
      "a key of another type than it names",
      HOST_KEY.replace("ssh-ed25519", "ssh-rsa"),
      "not an OpenSSH public key",
    ],
    [
      "a key with its data cut short",
      `ssh-ed25519 ${KEY_DATA.slice(0, 40)}`,
      "not an OpenSSH public key",
    ],
  ])(
    "stops before the play when the saved public key is %s",
    async (_case, key, why) => {
      const failed = deploy(withField("andrew-mbp/public-key", key))

      await expect(failed).rejects.toThrow("andrew-mbp/public-key")
      await expect(failed).rejects.toThrow(why)
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // Intent: a job has nobody at a terminal, so it signs in only to the machine holding the saved host key
  // (review of 55c7ec002, pbs-unverified-host). The refusal itself, against a real sshd, is tested with
  // withSshPublicKeyIdentities in @ha/ssh-public-keys.
  it("signs in only to the saved host key when PBS_REQUIRE_HOST_KEY=1", async () => {
    process.env.PBS_REQUIRE_HOST_KEY = "1"

    await deploy(configurationApi())

    const [, , , where] = (withSshPublicKeyIdentities as jest.Mock).mock
      .calls[0]
    expect(where).toEqual({
      destination: "root@10.2.0.50",
      hostKey: `${HOST_KEY} root@pbs`,
    })
    const [, , vars] = (runPlaybook as jest.Mock).mock.calls[0]
    // Nothing the job starts may outlive it (review of 265d850c2, pbs-control-master-lifetime).
    expect(vars.ansible_ssh_args).toBe(
      "-F /dev/null -C -o ControlMaster=no -o ControlPath=none",
    )
  })

  it.each([
    ["blank", " "],
    ["not a key", "SHA256:x"],
  ])(
    "stops before the play when the required host key is %s",
    async (_case, key) => {
      process.env.PBS_REQUIRE_HOST_KEY = "1"

      await expect(deploy(withField("pbs/ssh-host-key", key))).rejects.toThrow(
        "pbs/ssh-host-key",
      )

      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // Intent: the phone job's list entry names the vault fields the deploy may load, so the job answers
  // for exactly what the deploy reads.
  it("reads exactly the fields its phone job names", async () => {
    const { reads, inputReads, env } = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
        "utf8",
      ),
    )["pbs:deploy"]
    process.env.PBS_ENABLE_NUT = "1"
    Object.assign(process.env, env)
    const api = configurationApi()

    await deploy(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) =>
      toOnePasswordReference(name, "home-ops"),
    )
    expect(read.sort()).toEqual([...reads, ...inputReads["1"]].sort())
  })

  it("adds the NUT server and account when PBS_ENABLE_NUT=1, its password as a secret variable", async () => {
    process.env.PBS_ENABLE_NUT = "1"

    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(vars).toMatchObject({
      pbs_nut_enabled: true,
      nut_server_host: "10.2.0.20",
      nut_monitor_username: "monitor",
    })
    expect(secretVars.nut_monitor_password).toBe(NUT_PASSWORD)
    expect(JSON.stringify(vars)).not.toContain(NUT_PASSWORD)
  })

  it("does not read the NUT account without PBS_ENABLE_NUT=1", async () => {
    const api = configurationApi()

    await deploy(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) => name)
    expect(read).not.toContain("nut/monitor-password")
  })

  it("leaves no file in the project holding a password or the key", async () => {
    process.env.PBS_ENABLE_NUT = "1"

    await deploy(configurationApi())

    for (const file of projectFiles()) {
      const text = fs.readFileSync(file, "utf8")
      for (const secret of SECRETS) {
        expect({ file, holds: text.includes(secret) }).toEqual({
          file,
          holds: false,
        })
      }
    }
  })
})
