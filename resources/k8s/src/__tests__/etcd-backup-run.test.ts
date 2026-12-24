import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

// Intent (the etcd backup plan): the real upload script, run with the restic
// image the CronJob names against a local repository, reports success only when
// both files read back identical, only then makes the copy the one a restore
// selects (--tag etcd), and keeps every copy for 7 days then one a day.
// Needs docker, like the alerting rule tests.

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = path.join(__dirname, "../../../..")
const scriptDir = path.join(root, "infrastructure/base/etcd-backup/scripts")
const cronJob = parse(
  readFileSync(
    path.join(root, "infrastructure/base/etcd-backup/cronjob.yaml"),
    "utf8",
  ),
)
const image: string =
  cronJob.spec.jobTemplate.spec.template.spec.containers.find(
    (c: any) => c.name === "upload",
  ).image

let dir: string
// /work is a Docker volume, not a folder of the host: restic's reads of a file
// on a host folder fail with an I/O error under Docker Desktop on macOS.
let work: string
const sub = (name: string) => {
  const p = path.join(dir, name)
  mkdirSync(p, { recursive: true })
  chmodSync(p, 0o777)
  return p
}

// Runs a shell command in the restic image as the current user, with the
// repository, a work directory, a fake /etc/kubernetes/pki and a restic shim
// that can corrupt what `restic dump` returns.
const inContainer = (command: string, env: Record<string, string> = {}) => {
  const envArgs = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`])
  return spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "--entrypoint",
      "/bin/sh",
      "-v",
      `${sub("repo")}:/repo`,
      "-v",
      `${work}:/work`,
      "-v",
      `${sub("host")}:/host-kubernetes:ro`,
      "-v",
      `${scriptDir}:/scripts:ro`,
      "-v",
      `${sub("shim")}:/shim:ro`,
      "-e",
      "RESTIC_PASSWORD=test-password",
      "-e",
      "RESTIC_REPOSITORY=/repo",
      "-e",
      "RESTIC_CACHE_DIR=/work/cache",
      "-e",
      "TMPDIR=/work",
      ...envArgs,
      image,
      "-c",
      command,
    ],
    { encoding: "utf8", timeout: 240_000 },
  )
}

const snapshots = (): { id: string; time: string; tags: string[] }[] =>
  JSON.parse(inContainer("restic snapshots --json").stdout)

const runScript = (env: Record<string, string> = {}) =>
  inContainer("PATH=/shim:$PATH /bin/sh /scripts/etcd-backup.sh", env)

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "etcd-backup-"))
  chmodSync(dir, 0o755)
  work = `etcd-backup-work-${path.basename(dir)}`.toLowerCase()
  sub("host/pki/etcd")
  sub("shim")
  const seeded = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${work}:/work`,
      "--entrypoint",
      "/bin/sh",
      image,
      "-c",
      "chmod 777 /work && printf 'etcd snapshot bytes' > /work/etcd-snapshot.db",
    ],
    { encoding: "utf8", timeout: 240_000 },
  )
  expect(seeded.status).toBe(0)
  writeFileSync(path.join(dir, "host/pki/ca.key"), "ca key bytes")
  // The shim appends one byte to what `restic dump` returns for the file named
  // in CORRUPT_DUMP, exits any `restic dump` with DUMP_EXIT after writing the right bytes, and fails `restic snapshots` when FAIL_LIST is set.
  writeFileSync(
    path.join(dir, "shim/restic"),
    [
      "#!/bin/sh",
      'if [ "$1" = dump ] && [ -n "${CORRUPT_DUMP:-}" ] && [ "$5" = "$CORRUPT_DUMP" ]; then',
      '  /usr/bin/restic "$@"; printf x; exit 0',
      "fi",
      'if [ "$1" = dump ] && [ -n "${DUMP_EXIT:-}" ]; then /usr/bin/restic "$@"; exit "$DUMP_EXIT"; fi',
      'if [ "$1" = snapshots ] && [ -n "${FAIL_LIST:-}" ]; then exit 1; fi',
      'exec /usr/bin/restic "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(path.join(dir, "shim/restic"), 0o755)
})

afterEach(() => {
  spawnSync("docker", ["volume", "rm", "--force", work])
  rmSync(dir, { recursive: true, force: true })
})

describe("the etcd-backup upload script", () => {
  jest.setTimeout(300_000)

  it("uploads both files, and a restore of the newest copy returns them identical", () => {
    const run = runScript()
    expect(run.status).toBe(0)
    expect(run.stdout).toContain("read back etcd-snapshot.db: identical")
    expect(run.stdout).toContain("read back pki.tar.gz: identical")

    const restore = inContainer(
      "restic restore latest --tag etcd --target /work/out --verify",
    )
    expect(restore.status).toBe(0)
    expect(inContainer("cat /work/out/etcd-snapshot.db").stdout).toBe(
      "etcd snapshot bytes",
    )
    const member = inContainer("tar -xzOf /work/out/pki.tar.gz pki/ca.key")
    expect(member.stdout).toBe("ca key bytes")
  })

  it.each(["/etcd-snapshot.db", "/pki.tar.gz"])(
    "fails and leaves no copy a restore can select when the read-back of %s differs",
    (file) => {
      const run = runScript({ CORRUPT_DUMP: file })
      expect(run.status).toBe(1) // cmp's status; a Docker launch failure is 125 to 127

      expect(snapshots().map((s) => s.tags.join(","))).toEqual(["etcd-pending"])
      expect(
        inContainer("restic restore latest --tag etcd --target /work/out")
          .status,
      ).not.toBe(0)

      // The next good run forgets the abandoned upload and keeps only its own.
      expect(runScript().status).toBe(0)
      expect(snapshots().map((s) => s.tags.join(","))).toEqual(["etcd"])
    },
  )

  it("fails and promotes nothing when a dump writes the right bytes but exits non-zero", () => {
    const run = runScript({ DUMP_EXIT: "3" })
    expect(run.status).toBe(3)
    expect(snapshots().map((s) => s.tags.join(","))).toEqual(["etcd-pending"])
  })

  it("promotes nothing when the snapshot listing fails, and leaves older pending copies pending", () => {
    expect(
      inContainer(
        "echo x > /work/fx && restic init -q && restic backup -q --host k8s-main --tag etcd-pending /work/fx",
      ).status,
    ).toBe(0)

    const run = runScript({ FAIL_LIST: "1" })
    expect(run.status).toBe(1) // the script's own stop, not a Docker launch failure
    expect(snapshots().map((s) => s.tags.join(","))).toEqual(["etcd-pending"])
  })

  it("keeps every copy for 7 days, then one a day for 30 days", () => {
    const at = (daysAgo: number, hour: number) => {
      const d = new Date()
      d.setUTCDate(d.getUTCDate() - daysAgo)
      d.setUTCHours(hour, 0, 0, 0)
      return d.toISOString().slice(0, 19).replace("T", " ")
    }
    // Two within 7 days, two on day 10, then one a day for days 8 to 47. The
    // run itself adds today. 30 daily copies include today and day 2, so the
    // older days that stay are days 8 to 35, and the day-10 pair keeps 12:00.
    const fixtureTimes = [
      at(2, 9),
      at(2, 15),
      at(10, 11),
      ...Array.from({ length: 40 }, (_, i) => at(8 + i, 12)),
    ]
    const expected = [
      at(2, 9),
      at(2, 15),
      ...Array.from({ length: 28 }, (_, i) => at(8 + i, 12)),
    ].sort()
    const fixture = [
      "mkdir -p /work/fx && echo fixture > /work/fx/f",
      "restic init >/dev/null",
      ...fixtureTimes.map(
        (t) =>
          `restic backup -q --host k8s-main --tag etcd --time "${t}" /work/fx`,
      ),
      `restic backup -q --host k8s-main --tag etcd-pending --time "${at(1, 3)}" /work/fx`,
    ].join(" && ")
    expect(inContainer(fixture).status).toBe(0)

    expect(runScript().status).toBe(0)

    const after = snapshots()
    expect(after.filter((s) => s.tags.includes("etcd-pending"))).toEqual([])
    const kept = after.map((s) => s.time.slice(0, 19).replace("T", " ")).sort()
    // The newest is this run's own copy, made now.
    expect(kept.slice(0, -1)).toEqual(expected)
    expect(kept.at(-1)).toBeDefined()
  })
})
