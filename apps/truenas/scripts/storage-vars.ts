/**
 * The variables of the storage network play tasks that come from the captain's
 * environment, read the same way by `deploy` and `storage-verify`:
 *
 *   TRUENAS_ISCSI_PATH        mgmt, both or storage. Not passed on when unset,
 *                             so the one default is the play's own, in
 *                             vars/storage-network.yml
 *   TRUENAS_STORAGE_NETWORK   apply: set the address of the second 10G port
 *   STORAGE_LINKS_CABLED      confirmed: the cables are in. The storage path
 *                             waits for it, see tasks/iscsi-exposure.yml
 *   TRUENAS_OLD_PATH_CHECKED  yes: the node has no session to the old portal
 *   TRUENAS_STORAGE_PATH_CHECKED
 *                             yes: the node has no session to the storage portal
 */
const ISCSI_PATHS = ["mgmt", "both", "storage"] as const

const storageVars = (env: NodeJS.ProcessEnv): Record<string, unknown> => {
  const path = env.TRUENAS_ISCSI_PATH
  if (
    path !== undefined &&
    !(ISCSI_PATHS as readonly string[]).includes(path)
  ) {
    throw new Error(
      `TRUENAS_ISCSI_PATH is "${path}"; use ${ISCSI_PATHS.join(", ")}.`,
    )
  }
  return {
    ...(path === undefined ? {} : { truenas_iscsi_path: path }),
    truenas_storage_apply: env.TRUENAS_STORAGE_NETWORK === "apply",
    truenas_links_cabled: env.STORAGE_LINKS_CABLED === "confirmed",
    truenas_iscsi_sessions_checked: env.TRUENAS_OLD_PATH_CHECKED === "yes",
    truenas_iscsi_storage_sessions_checked:
      env.TRUENAS_STORAGE_PATH_CHECKED === "yes",
  }
}

export { ISCSI_PATHS, storageVars }
