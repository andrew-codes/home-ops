import { ensureCollection, runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lookup } from "node:dns/promises"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { requireConfig } from "../../k8s-ci/scripts/config"
import { network as ciMachine } from "../../k8s-ci/scripts/vm"
import { withGuestSession } from "./guest-session"
import { note } from "./note"
import { deploymentDir, probeScript, resetDir } from "./paths"
import { keepReset, releaseReset, whileResetIsHeld } from "./reset"
import { loadNode } from "./settings"
import { guestConnection } from "./snapshot"
import { storageControl, storageTarget, type Control } from "./storage-control"
import { ciNetwork, network, snapshotPrefix, vmId } from "./vm"

// Ansible and ssh name the machine they reach, and no output of this run may.
const quiet = { quiet: true }

// probe.py's CONTROL_WINDOW_SECONDS.
const controlWindowMs = 900_000

/**
 * Proves the VM reaches GitHub and nothing at home. HOO-711's probe runs inside Windows
 * as the jobs' user, between two controls that reach every target: from this computer,
 * and from k8s-main for the storage target.
 * `--inventory` is the private target list infrastructure/base/arc/README.md describes.
 * A passing probe releases the service, which rolls the VM back before a job.
 * A probe that did not show the storage target blocked takes an isolation hold, which only
 * a release ends. Any other inconclusive probe leaves an existing one in place.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  if (typeof options?.inventory !== "string") {
    throw new Error("Pass --inventory=<the private JSON file of targets>.")
  }
  // Nx runs the target in the project's folder; a path is meant from where it was typed.
  const inventory = path.resolve(
    process.env.INIT_CWD ?? process.cwd(),
    options.inventory,
  )
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  const controlHost = await requireConfig(configurationApi, "k8s/ip")
  const storage = storageTarget()
  ensureCollection("ansible.windows")
  // The list is the user's own, so each call holds it to the two paths a job must never have.
  // Node's own error names the host.
  const node = await lookup(nodeHost, 4).catch(() => {
    throw new Error("The Proxmox node's name does not resolve.")
  })
  const required = [ciMachine.address, node.address]
    .map((address) => `${address}:22`)
    .join(" ")

  // Only this run reads it, and it goes when the run ends: the guest's targets are addresses.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-probe-"))
  const file = (name: string) => path.join(work, name)
  // Every step reads this copy, so that a list saved during the run changes none of them.
  const targets = file("targets.json")
  const runId = randomUUID()
  // Set by verify's verdict alone, so that a run that stops anywhere before it leaves the hold.
  let storageBlocked = false
  const probe = (mode: string, args: string[], expected = [0]) => {
    const done = spawnSync(
      "python3",
      [probeScript, mode, "--inventory", targets, ...args],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PROBE_REQUIRE: required,
          PROBE_STORAGE: storage,
          PROBE_RUN: runId,
        },
      },
    )
    // `guest-targets` answers with addresses, which stay out of the log.
    if (mode !== "guest-targets") {
      for (const line of `${done.stdout}${done.stderr}`.split("\n")) {
        if (line) note(line)
      }
    }
    if (mode === "verify") {
      storageBlocked = /^Storage target blocked$/m.test(done.stdout)
    }
    if (!expected.includes(done.status as number)) {
      throw new Error(
        `The probe's ${mode} step failed. Isolation is not proven.`,
      )
    }
    return { status: done.status, stdout: done.stdout }
  }
  const onNode = (playbook: string, vars: Record<string, unknown> = {}) =>
    runPlaybook(
      playbook,
      [nodeHost],
      {
        pve_node: nodeName,
        vm_id: vmId,
        snapshot_prefix: snapshotPrefix,
        ...vars,
      },
      undefined,
      undefined,
      quiet,
    )

  const fromControlHost = (
    control: Pick<Control, "phase" | "before" | "host" | "out">,
  ) =>
    storageControl(controlHost, {
      ...control,
      run: runId,
      inventory: targets,
    })

  let reachedATarget = false
  let leftHeld = false
  // Until the node takes it, only the maintenance hold stands, which a `resume` ends.
  let holdMissing = false
  const isolate = async () => {
    holdMissing = true
    await keepReset(nodeHost, quiet)
    holdMissing = false
  }
  try {
    fs.copyFileSync(inventory, targets)
    await whileResetIsHeld(
      nodeHost,
      async () => {
        // One clock around both controls, whatever the two computers' clocks say.
        const started = performance.now()
        fromControlHost({
          phase: "control-before",
          out: file("storage-before.json"),
        })
        probe("control-before", [
          "--storage-control",
          file("storage-before.json"),
          "--out",
          file("before.json"),
        ])
        await onNode(path.join(resetDir, "probe-node.yml"))
        await onNode(path.join(deploymentDir, "start.yml"), {
          from_clean: true,
          guest_ip: network.address,
          // As in snapshot.ts: probe.yml waits by itself, within the limit.
          wait_for_ssh: false,
        })
        await withGuestSession((session) =>
          runPlaybook(
            path.join(resetDir, "probe.yml"),
            [network.address],
            {
              ...guestConnection,
              ...session,
              observed_file: file("observed.json"),
            },
            undefined,
            { probe_request: probe("guest-targets", []).stdout.trim() },
            quiet,
          ),
        )
        // Exit 2: passed so far, pending the control after. Exit 1 with a record: failed,
        // and the run goes on so that verify names the targets Windows reached.
        const guest = probe(
          "guest",
          [
            "--before",
            file("before.json"),
            "--observed",
            file("observed.json"),
            "--local-subnet",
            ciNetwork,
            "--out",
            file("guest.json"),
          ],
          [1, 2],
        )
        const failed = "The probe's guest step failed. Isolation is not proven."
        if (!fs.existsSync(file("guest.json"))) throw new Error(failed)
        // Read now: the steps below can fail, and the service must still stay held.
        const seen: { targets: string[] } = JSON.parse(
          fs.readFileSync(file("guest.json"), "utf8"),
        )
        reachedATarget = seen.targets.includes("open")
        if (reachedATarget) await isolate()
        const records = [
          "--before",
          file("before.json"),
          "--host-result",
          file("guest.json"),
        ]
        fromControlHost({
          phase: "control-after",
          before: file("before.json"),
          host: file("guest.json"),
          out: file("storage-after.json"),
        })
        if (performance.now() - started > controlWindowMs) {
          throw new Error(
            "The storage controls took more than 15 minutes. Isolation is not proven.",
          )
        }
        probe("control-after", [
          ...records,
          "--storage-control",
          file("storage-after.json"),
          "--out",
          file("after.json"),
        ])
        probe("verify", [
          ...records,
          "--after",
          file("after.json"),
          "--storage-before",
          file("storage-before.json"),
          "--storage-after",
          file("storage-after.json"),
        ])
        if (guest.status !== 2) throw new Error(failed)
      },
      async () => {
        leftHeld = reachedATarget || !storageBlocked
        // Not the maintenance hold alone, which a deploy or a `resume` ends.
        if (!storageBlocked) await isolate()
        return leftHeld
      },
      quiet,
    )
    // Only a probe that passed gets here. It ends the hold an earlier one left.
    await releaseReset(nodeHost, quiet)
  } finally {
    if (reachedATarget) note("Windows reached a target it should not")
    else if (leftHeld) note("The storage target is not proven blocked")
    if (holdMissing) {
      note("The isolation hold is not set on the node")
      logger.info("Run the probe again before any resume or deploy.")
    } else if (reachedATarget) {
      note("The reset service stays held and gives no job")
      logger.info("Close that hole, then run the probe again.")
    } else if (leftHeld) {
      note("The reset service stays held")
      logger.info("Fix the cause, then run the probe again.")
    }
    fs.rmSync(work, { recursive: true, force: true })
  }
  note("The probe passed: the VM reaches GitHub and no listed target.")
  note("The reset service is released")
}

export default run
