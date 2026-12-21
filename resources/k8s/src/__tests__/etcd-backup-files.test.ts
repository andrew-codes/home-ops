import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parse, parseAllDocuments } from "yaml"

// Intent (the etcd backup plan): the etcd-backup CronJob saves the files that
// `provision --restore` reads, under the same names, so the newest copy in
// Backblaze can be put into ._secrets/<env>/backup and restored unchanged.

/* eslint-disable @typescript-eslint/no-explicit-any */
const root = path.join(__dirname, "../../../..")
const read = (relative: string) =>
  readFileSync(path.join(root, relative), "utf8")

const restoreState = read(
  "resources/k8s/src/deployment/playbooks/restore-state.yml",
)
const script = read("infrastructure/base/etcd-backup/scripts/etcd-backup.sh")
const cronJob = parse(read("infrastructure/base/etcd-backup/cronjob.yaml"))

const filesRestoreReads = [
  ...restoreState.matchAll(/src: "\{\{ restoreDir \}\}\/([^"]+)"/g),
].map((match) => match[1])

describe("the etcd-backup job file names and restore-state.yml", () => {
  it("reads the two files the playbook copies from the backup directory", () => {
    expect([...filesRestoreReads].sort()).toEqual([
      "etcd-snapshot.db",
      "pki.tar.gz",
    ])
  })

  it("uploads every file the playbook reads", () => {
    const backup = script.match(/^restic backup .*$/m)?.[0] ?? ""
    for (const file of filesRestoreReads) {
      expect(backup.split(/\s+/)).toContain(file)
    }
  })

  it("saves the snapshot where the script uploads it from", () => {
    const snapshot =
      cronJob.spec.jobTemplate.spec.template.spec.initContainers.find(
        (container: any) => container.name === "snapshot",
      )
    expect(snapshot.command.at(-1)).toBe("/work/etcd-snapshot.db")
  })

  it("restores the snapshot into a scratch directory before anything is uploaded", () => {
    const spec = cronJob.spec.jobTemplate.spec.template.spec
    const names = spec.initContainers.map((c: any) => c.name)
    expect(names.indexOf("restore-check")).toBeGreaterThan(
      names.indexOf("snapshot"),
    )
    const restore = spec.initContainers[names.indexOf("restore-check")]
    expect(restore.command.slice(0, 3)).toEqual([
      "etcdutl",
      "snapshot",
      "restore",
    ])
    expect(restore.command).toContain("/work/etcd-snapshot.db")
    // The root filesystem is read-only, so etcdutl needs a destination on the
    // shared work volume, and the upload script removes it before archiving.
    expect(restore.command).toContain("--data-dir=/work/restore-check")
    expect(script).toMatch(/^rm -rf restore-check\b/m)
    expect(spec.containers.some((c: any) => c.name === "upload")).toBe(true)
  })

  it("archives the PKI as a pki directory, which the playbook unpacks into /etc/kubernetes", () => {
    expect(script).toMatch(/tar -czf pki\.tar\.gz -C \/host-kubernetes pki$/m)
    expect(restoreState).toContain('dest: "{{ kubeDir }}"')
  })
})

describe("the production etcd-backup render", () => {
  const rendered = (() => {
    const result = spawnSync(
      "kubectl",
      ["kustomize", path.join(root, "infrastructure/production/etcd-backup")],
      { encoding: "utf8" },
    )
    if (result.status !== 0) throw new Error(result.stderr)
    return parseAllDocuments(result.stdout).map((d) => d.toJS() as any)
  })()
  const job = rendered.find((d) => d.kind === "CronJob")
  const map = rendered.find((d) => d.kind === "ConfigMap")

  it("runs at minute 15 of every sixth hour, in UTC", () => {
    expect(job.spec.schedule).toBe("15 */6 * * *")
    expect(job.spec.timeZone).toBe("Etc/UTC")
  })

  it("mounts the generated script ConfigMap by its rendered name", () => {
    const volumes = job.spec.jobTemplate.spec.template.spec.volumes
    const scripts = volumes.find((v: any) => v.name === "scripts")
    expect(scripts.configMap.name).toBe(map.metadata.name)
    expect(Object.keys(map.data)).toEqual(["etcd-backup.sh"])
  })
})

describe("the production alerting overlay", () => {
  it("renders both etcd backup alerts", () => {
    const result = spawnSync(
      "kubectl",
      ["kustomize", path.join(root, "deployments/production/alerting")],
      { encoding: "utf8" },
    )
    if (result.status !== 0) throw new Error(result.stderr)
    const alerts = parseAllDocuments(result.stdout)
      .map((d) => d.toJS() as any)
      .filter((d) => d.kind === "VMRule" && d.metadata.name === "etcd-backup")
      .flatMap((d) => d.spec.groups.flatMap((g: any) => g.rules))
      .map((r: any) => r.alert)
    expect(alerts.sort()).toEqual(["EtcdBackupMissing", "EtcdBackupStale"])
  })
})
