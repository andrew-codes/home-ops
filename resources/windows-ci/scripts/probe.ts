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
import unifiCi from "../../../apps/unifi/scripts/ci"
import { requireConfig } from "../../k8s-ci/scripts/config"
import { network as ciMachine } from "../../k8s-ci/scripts/vm"
import { withGuestSession } from "./guest-session"
import { note } from "./note"
import { deploymentDir, probeScript, resetDir, targetsScript } from "./paths"
import { keepReset, releaseReset, whileResetIsHeld } from "./reset"
import { loadNode } from "./settings"
import { guestConnection } from "./snapshot"
import { storageControl, storageTarget, type Control } from "./storage-control"
import { ciNetwork, network, snapshotPrefix, vmId } from "./vm"

// Ansible and ssh print the machine's address, which no output of this run may hold.
const quiet = { quiet: true }

// What targets.py builds the Windows list from, beside the CI machine it reads itself.
const targetValues = [
  "unifi/ip",
  "pve-next/host",
  "pve-node-2/host",
  "k8s/ip",
  "truenas/ip",
  "windows-dev/ip",
  "home-gateway/ip",
] as const

/**
 * The fixed list of home addresses, which infrastructure/base/arc/targets.py
 * builds for both CI probes. The values go on standard input: they are addresses.
 */
const targetList = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<string> => {
  const values: Record<string, string> = {}
  for (const name of targetValues) {
    values[name] = await requireConfig(configurationApi, name)
  }
  const built = spawnSync("python3", ["-B", targetsScript, "windows"], {
    input: JSON.stringify(values),
    encoding: "utf8",
  })
  if (built.status !== 0) {
    // It names the target that failed, never its address.
    for (const line of built.stderr.split("\n")) if (line) note(line)
    throw new Error("The target list could not be built. Nothing was probed.")
  }
  return built.stdout
}

/**
 * `unifi:ci-verify`, before anything is held, probed or released: the fixed list
 * says nothing about the router's own CI rules.
 */
const verifyRouter = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  try {
    // Its lines and errors can quote addresses, which this run never prints.
    await unifiCi(configurationApi, undefined, {
      mode: "verify",
      out: () => undefined,
    })
  } catch {
    note("The router's CI rules did not verify")
    throw new Error(
      "The router's CI rules did not verify, so nothing was probed. Run unifi:ci-verify to see why.",
    )
  }
}

// probe.py's CONTROL_WINDOW_SECONDS.
const controlWindowMs = 900_000

/**
 * Shows that the VM reaches GitHub and none of a fixed list of home TCP ports. HOO-711's probe runs inside Windows
 * as the jobs' user, between two controls that reach every target: from this computer,
 * and from k8s-main for the storage target.
 * It passes only after `unifi:ci-verify` has, and then shows only that the fixed list's TCP
 * ports did not answer: it claims nothing about other ports or devices, forwarded ports or
 * ports opened by UPnP.
 * A passing probe releases the service, which rolls the VM back before a job.
 * A probe that proves nothing leaves any existing isolation hold in place.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await verifyRouter(configurationApi)
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  const controlHost = await requireConfig(configurationApi, "k8s/ip")
  const storage = storageTarget()
  ensureCollection("ansible.windows")
  // Each call holds the list to the two paths a job must never have.
  // Node's own error names the host.
  const node = await lookup(nodeHost.address, 4).catch(() => {
    throw new Error("The Proxmox node's name does not resolve.")
  })
  const required = [ciMachine.address, node.address]
    .map((address) => `${address}:22`)
    .join(" ")
  const list = await targetList(configurationApi)

  // Only this run reads it, and it goes when the run ends: the guest's targets are addresses.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-probe-"))
  const file = (name: string) => path.join(work, name)
  // Every step reads this one file.
  const targets = file("targets.json")
  const runId = randomUUID()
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
  // A `keep` that fails may still have reached the node.
  let holdConfirmed = false
  try {
    fs.writeFileSync(targets, list, { mode: 0o600 })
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
            { playChecks: [network.address] },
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
        if (reachedATarget) {
          await keepReset(nodeHost, quiet)
          holdConfirmed = true
        }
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
      () => reachedATarget,
      quiet,
    )
    // Only a probe that passed gets here. It ends the hold an earlier one left.
    await releaseReset(nodeHost, quiet)
  } finally {
    if (reachedATarget) {
      note("Windows reached a target it should not")
      if (holdConfirmed) {
        note("The reset service stays held and gives no job")
        logger.info("Close that hole, then run the probe again.")
      } else {
        note("The isolation hold on the node could not be confirmed")
        note("Do not resume or deploy before you have checked the node.")
      }
    }
    fs.rmSync(work, { recursive: true, force: true })
  }
  note("The probe passed: the VM reaches GitHub and no listed target.")
  note("The reset service is released")
}

export default run
