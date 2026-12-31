import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { parse } from "yaml"
import { storageControlScript, storageVars } from "./paths"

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
  /** The name of this run, which the record must carry. */
  run: string
  /** Files: the private target list, and for the control after, what it is after. */
  inventory: string
  before?: string
  host?: string
  out: string
}

const encoded = (file: string): string =>
  fs.readFileSync(file).toString("base64")

/**
 * Asks k8s-main, which is on that network, to connect to the storage target: a login there
 * that runs this one check, installed by set-up-firstmate-keys. Nothing printed holds its
 * address.
 */
const storageControl = (
  address: string,
  { phase, run, inventory, before, host, out }: Control,
): void => {
  const done = spawnSync("python3", ["-B", storageControlScript], {
    input: JSON.stringify({
      address,
      phase,
      run,
      inventory: encoded(inventory),
      ...(before && { before: encoded(before) }),
      ...(host && { host: encoded(host) }),
    }),
    encoding: "utf8",
    env: process.env,
  })
  if (done.status !== 0) {
    throw new Error(
      `The storage ${phase} from k8s-main failed. Isolation is not proven.`,
    )
  }
  fs.writeFileSync(out, done.stdout, { mode: 0o600 })
}

export { storageControl, storageTarget, type Control }
