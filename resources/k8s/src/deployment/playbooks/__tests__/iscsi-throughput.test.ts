import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const playbook = path.join(__dirname, "..", "iscsi-throughput.yml")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// The minimum of iscsi_min_mib_per_s in the playbook, typed here so a change to it is seen.
const MINIMUM_MIB_PER_S = 50
const SAMPLE_MIB = 1024

// Stand-ins for the two commands the play runs. lsblk prints the block devices and their
// transports as `lsblk -dn -o NAME,TRAN` does; dd writes its last statistics line to stderr
// as GNU dd does, with the elapsed time the test chooses, and logs that it ran.
const run = (lsblkOut: string, ddSeconds: string, ddBytes = "1073741824") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-iscsi-throughput-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  fs.writeFileSync(
    path.join(bin, "lsblk"),
    `#!/bin/sh\nprintf '%s\\n' "$STANDIN_LSBLK"\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(bin, "dd"),
    `#!/bin/sh\necho "$*" >> "$STANDIN_LOG"\necho "$STANDIN_DD_BYTES bytes (1.1 GB, 1.0 GiB) copied, $STANDIN_DD_SECONDS s, 119 MB/s" >&2\n`,
    { mode: 0o755 },
  )
  const log = path.join(dir, "dd.log")
  fs.writeFileSync(log, "")
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      playbook,
      "-e",
      "ansible_connection=local",
      "-e",
      "ansible_become=false",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_LOCALHOST_WARNING: "false",
        ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible"),
        STANDIN_LSBLK: lsblkOut,
        STANDIN_DD_SECONDS: ddSeconds,
        STANDIN_DD_BYTES: ddBytes,
        STANDIN_LOG: log,
      },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    dd: fs.readFileSync(log, "utf8").trim(),
  }
}

needsAnsible(describe)("iscsi-throughput.yml", () => {
  it("passes when the attached iSCSI disk reads above the minimum", () => {
    // 1024 MiB in 9.0 s is 113.8 MiB/s, about 900 Mbit/s on a gigabit link.
    const result = run("sda sata\nsdb iscsi\n", "9.0")

    expect(result.status).toBe(0)
    expect(result.output).toContain("PASS: /dev/sdb read 113.8 MiB/s")
    expect(result.dd).toBe(
      `if=/dev/sdb of=/dev/null bs=1M count=${SAMPLE_MIB} iflag=direct`,
    )
  })

  it("fails when the read is under the minimum", () => {
    // 1024 MiB in 30.0 s is 34.1 MiB/s, under the 50 MiB/s minimum.
    const result = run("sdb iscsi\n", "30.0")

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      `FAIL: /dev/sdb read 34.1 MiB/s, under the ${MINIMUM_MIB_PER_S} MiB/s minimum.`,
    )
  })

  it("rates a volume under 1 GiB by the bytes dd copied, not by 1 GiB", () => {
    // 512 MiB in 9.0 s is 56.9 MiB/s. Taking the sample size as 1 GiB would say 113.8.
    const result = run("sdb iscsi\n", "9.0", "536870912")

    expect(result.status).toBe(0)
    expect(result.output).toContain("PASS: /dev/sdb read 56.9 MiB/s")
  })

  it("fails without reading when no iSCSI disk is attached", () => {
    const result = run("sda sata\nsr0 sata\n", "9.0")

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No iSCSI disk is attached to this node")
    expect(result.dd).toBe("")
  })
})
