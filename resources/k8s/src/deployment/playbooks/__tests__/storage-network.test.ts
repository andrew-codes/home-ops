import { ChildProcess, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const playbooks = path.join(__dirname, "..")
const deployment = path.join(playbooks, "..")
const k8s = path.join(deployment, "..", "..")
const tmpDirs: string[] = []

const vars = parse(
  fs.readFileSync(path.join(deployment, "vars", "storage-network.yml"), "utf8"),
) as {
  storage_nic_mac: string
  storage_node_address: string
  storage_prefix: number
  storage_nas_address: string
}

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-storage-"))
  tmpDirs.push(dir)
  return dir
}

describe("the storage NIC", () => {
  const terraform = fs.readFileSync(
    path.join(k8s, "src", "provision", "provision.tf"),
    "utf8",
  )

  it("has the MAC Terraform gives it", () => {
    // The two cannot share a file: one is HCL and the other an Ansible vars file.
    expect(terraform).toContain(`storage_mac = "${vars.storage_nic_mac}"`)
  })

  it("is a second NIC on vmbr1 with no address of its own from Proxmox", () => {
    expect(terraform).toMatch(
      /network\s*{\s*id\s*=\s*1\s*model\s*=\s*"virtio"\s*bridge\s*=\s*"vmbr1"\s*macaddr\s*=\s*local\.storage_mac\s*}/,
    )
    expect(terraform).not.toMatch(/^\s*ipconfig1\s*=/m)
  })

  it("is the NIC the vm-apply plan check allows", () => {
    const { STORAGE_NIC } = require("../../../../scripts/plan-check")
    expect(STORAGE_NIC).toEqual({
      id: 1,
      bridge: "vmbr1",
      macaddr: vars.storage_nic_mac,
    })
  })
})

describe("tasks/storage-network.yml", () => {
  // Runs the real task file with `netplan` and `networkctl` swapped for logging stand-ins,
  // against a scratch netplan file.
  const apply = (dir: string, netplanRc = 0) => {
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin, { recursive: true })
    const log = path.join(dir, "calls.log")
    for (const [tool, rc] of [
      ["netplan", netplanRc],
      ["networkctl", 0],
    ] as const) {
      fs.writeFileSync(
        path.join(bin, tool),
        `#!/bin/sh\necho "${tool} $@" >> "${log}"\nexit ${rc}\n`,
        { mode: 0o755 },
      )
    }
    const file = path.join(dir, "play.yml")
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          hosts: "localhost",
          connection: "local",
          gather_facts: false,
          vars_files: [path.join(deployment, "vars", "storage-network.yml")],
          tasks: [
            {
              "ansible.builtin.import_tasks": path.join(
                deployment,
                "tasks",
                "storage-network.yml",
              ),
            },
          ],
        },
      ]),
    )
    // Extra vars win over the vars file, which a play's own `vars` do not.
    const extra = path.join(dir, "extra.json")
    fs.writeFileSync(
      extra,
      JSON.stringify({
        storage_netplan_file: path.join(dir, "60-storage.yaml"),
      }),
    )
    const result = spawnSync(
      "ansible-playbook",
      ["-i", "localhost,", "-e", `@${extra}`, file],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCALHOST_WARNING: "false",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        },
      },
    )
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      calls: fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").trim().split("\n")
        : [],
      file: path.join(dir, "60-storage.yaml"),
    }
  }

  it("writes the address with no gateway, checks it, and reloads only networkd", () => {
    const dir = scratch()

    const run = apply(dir)

    expect(run.status).toBe(0)
    expect(run.calls).toEqual(["netplan generate", "networkctl reload"])
    const written = parse(fs.readFileSync(run.file, "utf8")) as {
      network: { ethernets: Record<string, Record<string, unknown>> }
    }
    expect(written.network.ethernets.storage0).toEqual({
      match: { macaddress: vars.storage_nic_mac },
      dhcp4: false,
      dhcp6: false,
      "accept-ra": false,
      "link-local": [],
      optional: true,
      addresses: [`${vars.storage_node_address}/${vars.storage_prefix}`],
    })
    const settings = fs
      .readFileSync(run.file, "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n")
    expect(settings).not.toMatch(/gateway|routes|nameservers/)
    expect(fs.statSync(run.file).mode & 0o777).toBe(0o600)
  })

  it("changes nothing on a second run", () => {
    const dir = scratch()
    apply(dir)
    fs.rmSync(path.join(dir, "calls.log"))

    const run = apply(dir)

    expect(run.status).toBe(0)
    expect(run.calls).toEqual([])
  })

  it("puts the previous file back when netplan rejects the new one", () => {
    const dir = scratch()
    const file = path.join(dir, "60-storage.yaml")
    fs.writeFileSync(file, "# the previous file\n", { mode: 0o600 })

    const run = apply(dir, 1)

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("rejected")
    expect(fs.readFileSync(file, "utf8")).toBe("# the previous file\n")
    expect(run.calls).toEqual(["netplan generate"])
  })

  it("removes the new file when there was none before and netplan rejects it", () => {
    const dir = scratch()

    const run = apply(dir, 1)

    expect(run.status).not.toBe(0)
    expect(fs.existsSync(run.file)).toBe(false)
    expect(run.calls).toEqual(["netplan generate"])
  })

  it.each(["storage-network.yml", "prepare.yml"])(
    "is imported by %s",
    (file) => {
      const plays = parse(
        fs.readFileSync(path.join(playbooks, file), "utf8"),
      ) as { tasks: Record<string, unknown>[] }[]
      const imports = plays
        .flatMap((p) => p.tasks)
        .map((t) => t["ansible.builtin.import_tasks"])
      expect(imports).toContain("../tasks/storage-network.yml")
    },
  )
})

describe("verify-storage-network.yml", () => {
  let server: ChildProcess
  let port = 0

  beforeAll(async () => {
    server = spawn("python3", [
      "-c",
      [
        "import socket,sys",
        "a=socket.socket();a.bind(('127.0.0.1',0));a.listen()",
        "print(a.getsockname()[1],flush=True)",
        "sys.stdin.read()",
      ].join(";"),
    ])
    const line: string = await new Promise((resolve) =>
      server.stdout?.once("data", (d) => resolve(String(d))),
    )
    port = Number(line.trim())
  })

  afterAll(() => {
    server.kill()
  })

  const link = (ifname: string, address: string, addresses: string[]) => ({
    ifname,
    address,
    addr_info: addresses.map((local) => ({
      family: "inet",
      local,
      prefixlen: 29,
    })),
  })

  type Options = {
    addresses?: string[]
    netplan?: boolean
    routes?: unknown[]
    defaultDev?: string
    cabled?: boolean
    pingRc?: number
    withNic?: boolean
  }

  const verify = (options: Options = {}) => {
    const dir = scratch()
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin)
    const nic =
      options.withNic === false
        ? []
        : [
            link(
              "ens19",
              vars.storage_nic_mac,
              options.addresses ?? [vars.storage_node_address],
            ),
          ]
    const answers = {
      "addr show": [link("ens18", "bc:24:11:f1:b9:10", ["10.2.0.144"]), ...nic],
      "route show": options.routes ?? [
        { dst: "default", dev: "ens18" },
        { dst: "192.168.20.0/29", dev: "ens19" },
      ],
      "route show default": [
        { dst: "default", dev: options.defaultDev ?? "ens18" },
      ],
    }
    fs.writeFileSync(path.join(dir, "answers.json"), JSON.stringify(answers))
    fs.writeFileSync(
      path.join(bin, "ip"),
      `#!/bin/sh\n[ "$1" = -j ] || exit 2\nshift\npython3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))[" ".join(sys.argv[2:])]))' '${path.join(dir, "answers.json")}' "$@"\n`,
      { mode: 0o755 },
    )
    fs.writeFileSync(
      path.join(bin, "ping"),
      `#!/bin/sh\necho "ping $@" >> "${path.join(dir, "ping.log")}"\nexit ${options.pingRc ?? 0}\n`,
      { mode: 0o755 },
    )
    const netplanFile = path.join(dir, "60-storage.yaml")
    if (options.netplan !== false) {
      fs.writeFileSync(netplanFile, `macaddress: "${vars.storage_nic_mac}"\n`)
    }
    const play = parse(
      fs.readFileSync(
        path.join(playbooks, "verify-storage-network.yml"),
        "utf8",
      ),
    ) as Record<string, unknown>[]
    play[0].connection = "local"
    play[0].become = false
    delete play[0].remote_user
    delete play[0].become_method
    delete play[0].become_user
    play[0].vars_files = [path.join(deployment, "vars", "storage-network.yml")]
    const file = path.join(dir, "play.yml")
    fs.writeFileSync(file, JSON.stringify(play))
    // Extra vars win over the vars file, which a play's own `vars` do not.
    const extra = path.join(dir, "extra.json")
    fs.writeFileSync(
      extra,
      JSON.stringify({
        storage_netplan_file: netplanFile,
        storage_nas_address: "127.0.0.1",
        storage_iscsi_port: port,
        storage_links_cabled: options.cabled ?? false,
      }),
    )
    const result = spawnSync(
      "ansible-playbook",
      ["-i", "localhost,", "-e", `@${extra}`, file],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCALHOST_WARNING: "false",
          ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        },
      },
    )
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      pings: fs.existsSync(path.join(dir, "ping.log")),
    }
  }

  it("passes without the cable and says the NAS checks are waiting for it", () => {
    const run = verify()

    expect(run.status).toBe(0)
    expect(run.output).not.toContain("FAIL")
    expect(run.output).toContain(
      "PASS - the storage NIC has exactly 192.168.20.2/29",
    )
    expect(run.output).toContain(
      "PAUSED - reaching 127.0.0.1: STORAGE_LINKS_CABLED is not confirmed",
    )
    expect(run.pings).toBe(false)
  })

  it("checks the NAS once the cable is confirmed", () => {
    const run = verify({ cabled: true })

    expect(run.status).toBe(0)
    expect(run.output).toContain("PASS - the NAS answers ping")
    expect(run.output).toContain("PASS - TCP")
    expect(run.output).not.toContain("PAUSED")
  })

  it("fails when the NAS does not answer with the cable confirmed", () => {
    const run = verify({ cabled: true, pingRc: 1 })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("FAIL - the NAS answers ping")
  })

  it("fails when the NIC is missing", () => {
    const run = verify({ withNic: false })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("FAIL - a NIC with MAC")
  })

  it("fails when the NIC has another address", () => {
    const run = verify({ addresses: ["192.168.20.3"] })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("FAIL - the storage NIC has exactly")
  })

  it("fails when the storage NIC has taken the default route", () => {
    const run = verify({ defaultDev: "ens19" })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain(
      "FAIL - the default route is still on another NIC",
    )
  })

  it("fails when a route other than the subnet goes through the storage NIC", () => {
    const run = verify({
      routes: [
        { dst: "default", dev: "ens18" },
        { dst: "10.0.0.0/8", dev: "ens19" },
      ],
    })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain(
      "FAIL - the storage NIC carries no default route",
    )
  })

  it("fails when the netplan file is missing", () => {
    const run = verify({ netplan: false })

    expect(run.status).not.toBe(0)
    expect(run.output).toContain("FAIL - ")
  })
})
