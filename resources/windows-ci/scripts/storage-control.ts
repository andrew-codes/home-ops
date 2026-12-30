import { runPlaybook } from "@ha/ansible"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { controlAgent, probeScript, resetDir, storageVars } from "./paths"

/** The storage network's iSCSI target, from the file the node and the router follow. */
const storageTarget = (): string => {
  const { storage_nas_address: address } = parse(
    fs.readFileSync(storageVars, "utf8"),
  )
  if (typeof address !== "string") {
    throw new Error("The storage network's NAS address is not set.")
  }
  return `${address}:3260`
}

type Control = {
  phase: "control-before" | "control-after"
  storage: string
  /** Files: the private target list, and for the control after, what it is after. */
  inventory: string
  before?: string
  host?: string
  out: string
}

const encoded = (file: string): string =>
  fs.readFileSync(file).toString("base64")

/**
 * Connects to the storage target from k8s-main, which is on that network, the way
 * ci:network-isolation takes its controls: control_agent.py runs probe.py from memory
 * there. `vars` are more Ansible variables.
 */
const storageControl = async (
  host: string,
  { phase, storage, inventory, before, host: observation, out }: Control,
  vars: Record<string, string> = {},
): Promise<void> => {
  const answer = `${out}.answer`
  const request = {
    phase,
    storage,
    inventory: encoded(inventory),
    ...(before && { before: encoded(before) }),
    ...(observation && { host: encoded(observation) }),
  }
  await runPlaybook(
    path.join(resetDir, "storage-control.yml"),
    [host],
    {
      // src/ssh.yml signs in with this key. A job has one of its own for k8s-main.
      job_identity: process.env.HOME_OPS_CONTROL_IDENTITY ?? "",
      answer_file: answer,
      ...vars,
    },
    undefined,
    {
      control_agent: fs
        .readFileSync(controlAgent, "utf8")
        .replace("__FIXED_PROBE_BASE64__", encoded(probeScript)),
      control_request: `${JSON.stringify(request)}\n`,
    },
  )
  const { ok, result } = JSON.parse(fs.readFileSync(answer, "utf8"))
  if (ok !== true) {
    throw new Error(
      `The storage ${phase} from k8s-main failed. Isolation is not proven.`,
    )
  }
  fs.writeFileSync(out, Buffer.from(result, "base64"), { mode: 0o600 })
}

export { storageControl, storageTarget }
