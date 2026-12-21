import { readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"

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

describe("the etcd-backup job and restore-state.yml", () => {
  it("reads the two files the playbook copies from the backup directory", () => {
    expect([...filesRestoreReads].sort()).toEqual([
      "etcd-snapshot.db",
      "pki.tar.gz",
    ])
  })

  it("uploads every file the playbook reads, and reads each back", () => {
    const backup = script.match(/^restic backup .*$/m)?.[0] ?? ""
    const readBack = script.match(/^for f in (.*); do$/m)?.[1] ?? ""
    for (const file of filesRestoreReads) {
      expect(backup.split(/\s+/)).toContain(file)
      expect(readBack.split(/\s+/)).toContain(file)
    }
  })

  it("saves the snapshot where the script uploads it from", () => {
    const snapshot =
      cronJob.spec.jobTemplate.spec.template.spec.initContainers.find(
        (container: any) => container.name === "snapshot",
      )
    expect(snapshot.command.at(-1)).toBe("/work/etcd-snapshot.db")
  })

  it("archives the PKI as a pki directory, which the playbook unpacks into /etc/kubernetes", () => {
    expect(script).toMatch(/tar -czf pki\.tar\.gz -C \/host-kubernetes pki$/m)
    expect(restoreState).toContain('dest: "{{ kubeDir }}"')
  })
})
