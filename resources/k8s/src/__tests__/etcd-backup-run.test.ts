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
      `${sub("work")}:/work`,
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
  sub("host/pki/etcd")
  sub("work")
  sub("shim")
  writeFileSync(path.join(dir, "work/etcd-snapshot.db"), "etcd snapshot bytes")
  writeFileSync(path.join(dir, "host/pki/ca.key"), "ca key bytes")
  // The shim appends one byte to what `restic dump` returns when asked to.
  writeFileSync(
    path.join(dir, "shim/restic"),
    '#!/bin/sh\nif [ "$1" = dump ] && [ -n "${CORRUPT_DUMP:-}" ]; then\n  /usr/bin/restic "$@"; printf x; exit 0\nfi\nexec /usr/bin/restic "$@"\n',
  )
  chmodSync(path.join(dir, "shim/restic"), 0o755)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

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
    expect(
      readFileSync(path.join(dir, "work/out/etcd-snapshot.db"), "utf8"),
    ).toBe("etcd snapshot bytes")
    const listing = inContainer("tar -tzf /work/out/pki.tar.gz")
    expect(listing.stdout.split("\n")).toContain("pki/ca.key")
  })

  it("fails and leaves no copy a restore can select when a read-back differs", () => {
    const run = runScript({ CORRUPT_DUMP: "1" })
    expect(run.status).not.toBe(0)

    const tags = snapshots().map((s) => s.tags.join(","))
    expect(tags).toEqual(["etcd-pending"])
    expect(
      inContainer("restic restore latest --tag etcd --target /work/out").status,
    ).not.toBe(0)

    // The next good run forgets the abandoned upload and keeps only its own.
    expect(runScript().status).toBe(0)
    expect(snapshots().map((s) => s.tags.join(","))).toEqual(["etcd"])
  })

  it("keeps every copy for 7 days, then one a day for 30 days", () => {
    const at = (daysAgo: number, hour: number) => {
      const d = new Date()
      d.setUTCDate(d.getUTCDate() - daysAgo)
      d.setUTCHours(hour, 0, 0, 0)
      return d.toISOString().slice(0, 19).replace("T", " ")
    }
    const old = [
      [2, 9],
      [2, 15],
      [10, 11],
      [10, 12],
      ...Array.from({ length: 30 }, (_, i) => [11 + i, 12]),
    ]
    const times = old.map(([d, h]) => at(d, h))
    const fixture = [
      "mkdir -p /work/fx && echo fixture > /work/fx/f",
      "restic init >/dev/null",
      ...times.map(
        (t) =>
          `restic backup -q --host k8s-main --tag etcd --time "${t}" /work/fx`,
      ),
      `restic backup -q --host k8s-main --tag etcd-pending --time "${at(1, 3)}" /work/fx`,
    ].join(" && ")
    expect(inContainer(fixture).status).toBe(0)

    expect(runScript().status).toBe(0)

    const kept = snapshots().map((s) => s.time.slice(0, 19).replace("T", " "))
    // Within 7 days: both kept.
    expect(kept).toEqual(expect.arrayContaining([at(2, 9), at(2, 15)]))
    // Two on one day beyond 7 days: only the later is kept.
    expect(kept).toContain(at(10, 12))
    expect(kept).not.toContain(at(10, 11))
    // 30 daily copies at most: the oldest of 31 days is gone.
    expect(kept).not.toContain(at(40, 12))
    // The abandoned upload is gone.
    expect(snapshots().filter((s) => s.tags.includes("etcd-pending"))).toEqual(
      [],
    )
  })
})
