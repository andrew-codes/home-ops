// Source: the ask that a deploy never replaces the NAS's working Backblaze
// credential with a key that Backblaze refuses, that a cloud sync cannot use or
// that could not be checked, and says which.
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { takeCall } from "../../testing/take-call"

const warn = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info: jest.fn(), warn } }))

import run from "../deploy"

const fixtures = path.join(__dirname, "../../src/deploy/__tests__/fixtures")
const [{ provider: onNas }] = JSON.parse(
  fs.readFileSync(path.join(fixtures, "cloudsync_credentials_b2.json"), "utf8"),
)
// The same key ID as on the NAS with another secret, so an equal ID shows nothing.
const stored = {
  "truenas/b2-key-id": onNas.account,
  "truenas/b2-key": "K000do-not-print-0021",
}
const syncBucket = "smith-simms-family-truenas"

// Knows that key ID with one secret. The answers are what Backblaze's v4 reference
// documents for a key limited to one bucket and for a refused key.
const backblaze =
  (secret: string, bucket: string): typeof fetch =>
  async (_, init) => {
    const { Authorization } = init!.headers as Record<string, string>
    const known = Buffer.from(`${onNas.account}:${secret}`).toString("base64")
    if (Authorization !== `Basic ${known}`) {
      return new Response(
        JSON.stringify({ status: 401, code: "unauthorized", message: "" }),
        { status: 401 },
      )
    }
    return new Response(
      JSON.stringify({
        accountId: "89ce10183189",
        authorizationToken: "4_do-not-print",
        apiInfo: {
          storageApi: {
            apiUrl: "https://api004.backblazeb2.com",
            allowed: {
              buckets: [{ id: "98599c3ea130c1c8a3110819", name: bucket }],
              capabilities: [
                "listBuckets",
                "listFiles",
                "readFiles",
                "writeFiles",
              ],
              namePrefix: null,
            },
          },
        },
      }),
    )
  }

needsAnsible(describe)("the Backblaze key of a deploy", () => {
  const { env } = process
  const realFetch = global.fetch
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-deploy-"))
  })
  afterEach(() => {
    process.env = env
    global.fetch = realFetch
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // The real script and playbook, limited to `tags`. Stand-ins: ssh runs what it
  // is given on this computer, and midclt is a NAS whose first sync task is
  // switched off. It refuses interface.query, the storage guard's first read, so
  // a run of the guard stops before any task can reach nft or need root.
  const deploy = async (
    answers: typeof fetch,
    items: Record<string, string> = {},
    tags = "cloudsync",
    read: string[] = [],
  ) => {
    const tasks = JSON.parse(
      fs.readFileSync(path.join(fixtures, "cloudsync_converged.json"), "utf8"),
    )
    tasks[0].enabled = false
    fs.writeFileSync(path.join(dir, "tasks.json"), JSON.stringify(tasks))
    const program = (name: string, script: string) =>
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}`, {
        mode: 0o755,
      })
    program(
      "ssh",
      `echo "$*" >> '${dir}/ssh.log'
for last; do :; done
exec sh -c "$last"
`,
    )
    program(
      "midclt",
      `shift
${takeCall(`${dir}/calls.log`, `${dir}/command-lines.log`)}
case "$1" in
  system.version) echo TrueNAS-27.0.0 ;;
  interface.query) exit 1 ;;
  pool.dataset.query) cat '${fixtures}/datasets_all.json' ;;
  cloudsync.query) cat '${dir}/tasks.json' ;;
  cloudsync.credentials.query) cat '${fixtures}/cloudsync_credentials_b2.json' ;;
  *) echo '{}' ;;
esac
`,
    )
    process.env = {
      ...env,
      PATH: `${dir}:${env.PATH}`,
      // Left over in the shell. No deploy may apply it.
      TRUENAS_B2_KEY_ID: "stale-key-id",
      TRUENAS_B2_KEY: "stale-key-do-not-print",
      ANSIBLE_HOME: path.join(dir, "ansible"),
      ANSIBLE_REMOTE_TMP: path.join(dir, "remote"),
      ANSIBLE_RUN_TAGS: tags,
      ANSIBLE_SSH_TRANSFER_METHOD: "piped",
    }
    global.fetch = answers
    const values: Record<string, string> = {
      "truenas/ip": "192.0.2.5",
      "truenas/ssh-host-key": standInHostKey("truenas"),
      "truenas/username": "admin",
      "truenas/health-dir": "/mnt/tank/health",
      "k8s/ip": "192.0.2.10",
      "pve-next/host": "192.0.2.20",
      ...stored,
      ...items,
    }
    await run({
      get: async (name: string) => {
        read.push(name)
        if (!(name in values)) throw new Error(`no ${name}`)
        return values[name]
      },
    } as unknown as Parameters<typeof run>[0])

    return {
      writes: fs
        .readFileSync(path.join(dir, "calls.log"), "utf8")
        .split("\n")
        .filter((call) => /^\S+\.(create|update) /.test(call)),
      commandLines: ["ssh.log", "command-lines.log"]
        .map((log) => fs.readFileSync(path.join(dir, log), "utf8"))
        .join(""),
      warnings: warn.mock.calls
        .map(([text]) => String(text))
        .filter((text) => text.includes("Backblaze key")),
    }
  }

  const held = (why: string) =>
    `The Backblaze key in 1Password (truenas/b2-key-id and truenas/b2-key) is not applied to the NAS: ${why}. A cloud credential the NAS already has stays as it is.`

  it.each([
    [
      "Backblaze refuses",
      backblaze(onNas.key, syncBucket),
      {},
      "Backblaze refuses it",
    ],
    [
      "reaches neither truenas/b2-bucket nor the license backup's own bucket",
      backblaze(stored["truenas/b2-key"], "home-ops-velero"),
      { "truenas/b2-bucket": "another-bucket" },
      "it does not reach the bucket another-bucket, smith-simms-family-truenas",
    ],
  ])(
    "leaves the NAS its credential when the key in 1Password is one that %s",
    async (_, answers, items, why) => {
      const { writes, warnings } = await deploy(answers, items)

      // The rest of the deploy goes on, with the credential the NAS has.
      expect(writes.length).toBeGreaterThan(0)
      expect(
        writes.filter((call) => !call.startsWith("cloudsync.update ")),
      ).toEqual([])
      expect(warnings).toEqual([held(why), held(why)])
    },
    60_000,
  )

  it("applies a key that Backblaze accepts for a sync, on no command line", async () => {
    const { writes, commandLines, warnings } = await deploy(
      backblaze(stored["truenas/b2-key"], syncBucket),
    )

    const [method, id, ...body] = writes[0].split(" ")
    expect([method, id, JSON.parse(body.join(" "))]).toEqual([
      "cloudsync.credentials.update",
      "3",
      {
        name: "Backblaze B2",
        provider: {
          type: "B2",
          account: stored["truenas/b2-key-id"],
          key: stored["truenas/b2-key"],
        },
      },
    ])
    expect(writes.slice(1)).toEqual(['cloudsync.update 1 {"enabled": true}'])
    expect(warnings).toEqual([])
    expect(commandLines).toContain("cloudsync.credentials.update 3 -")
    expect(commandLines).not.toContain(stored["truenas/b2-key"])
  }, 60_000)

  // Source: the NAS deploy of the storage guard is approved for that tag alone,
  // so it may reach nothing else.
  it("reads only the NAS address, user, host key and script directory, and asks Backblaze nothing, for the storage guard alone", async () => {
    const answers = jest.fn(backblaze(stored["truenas/b2-key"], syncBucket))
    const read: string[] = []

    await expect(deploy(answers, {}, "storage-guard", read)).rejects.toThrow()

    expect(read).toEqual([
      "truenas/ip",
      "truenas/username",
      "truenas/ssh-host-key",
      "truenas/health-dir",
    ])
    expect(answers).not.toHaveBeenCalled()
    expect(
      fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n"),
    ).toEqual(["system.version", "interface.query"])
  }, 60_000)

  // The guard's play checks health_dir before its first read, so a run that
  // stops before that read was given the value in 1Password.
  it("passes truenas/health-dir on to the storage guard's play", async () => {
    await expect(
      deploy(
        backblaze(stored["truenas/b2-key"], syncBucket),
        { "truenas/health-dir": "not/a/pool/path" },
        "storage-guard",
      ),
    ).rejects.toThrow()

    expect(
      fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n"),
    ).toEqual(["system.version"])
  }, 60_000)

  it("sends the NAS nothing for the storage guard alone when no host key of it is saved", async () => {
    await expect(
      deploy(
        backblaze(stored["truenas/b2-key"], syncBucket),
        { "truenas/ssh-host-key": "", "truenas-firstmate-ssh/host-key": "" },
        "storage-guard",
      ),
    ).rejects.toThrow("No SSH host key is saved for truenas")

    expect(fs.existsSync(path.join(dir, "ssh.log"))).toBe(false)
  }, 60_000)
})
