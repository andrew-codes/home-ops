/**
 * The variables of the storage bridge tasks that come from the captain's environment:
 *
 *   PVE_STORAGE_NIC      the spare physical port (no default: read it with `probe-storage`)
 *   PVE_STORAGE_BRIDGE   apply: write the bridge. Without it the play only reports
 *   STORAGE_LINKS_CABLED confirmed: the cables are in. The link check waits for it
 */
const NIC_NAME = /^[A-Za-z0-9_.-]+$/

const storageVars = (
  env: NodeJS.ProcessEnv,
  options: { needNic: boolean },
): Record<string, unknown> => {
  const nic = env.PVE_STORAGE_NIC?.trim()
  if (options.needNic && !nic) {
    throw new Error(
      "PVE_STORAGE_NIC is not set. It has no default: run `yarn nx run pve:probe-storage` and pass the spare port it shows.",
    )
  }
  if (nic && !NIC_NAME.test(nic)) {
    throw new Error(`PVE_STORAGE_NIC "${nic}" is not an interface name.`)
  }
  return {
    ...(nic ? { pve_storage_nic: nic } : {}),
    pve_storage_apply: env.PVE_STORAGE_BRIDGE === "apply",
    pve_links_cabled: env.STORAGE_LINKS_CABLED === "confirmed",
  }
}

export { storageVars }
