import { storageVars } from "../storage-vars"

describe("storageVars", () => {
  test("leaves an unnamed path to the play, with everything unconfirmed", () => {
    expect(storageVars({})).toEqual({
      truenas_storage_apply: false,
      truenas_links_cabled: false,
      truenas_iscsi_sessions_checked: false,
      truenas_iscsi_storage_sessions_checked: false,
    })
  })

  test("reads the captain's confirmations from the environment", () => {
    expect(
      storageVars({
        TRUENAS_ISCSI_PATH: "storage",
        TRUENAS_STORAGE_NETWORK: "apply",
        STORAGE_LINKS_CABLED: "confirmed",
        TRUENAS_OLD_PATH_CHECKED: "yes",
        TRUENAS_STORAGE_PATH_CHECKED: "yes",
      }),
    ).toEqual({
      truenas_iscsi_path: "storage",
      truenas_storage_apply: true,
      truenas_links_cabled: true,
      truenas_iscsi_sessions_checked: true,
      truenas_iscsi_storage_sessions_checked: true,
    })
  })

  test("only the exact confirmation words count", () => {
    const vars = storageVars({
      TRUENAS_STORAGE_NETWORK: "true",
      STORAGE_LINKS_CABLED: "yes",
      TRUENAS_OLD_PATH_CHECKED: "confirmed",
      TRUENAS_STORAGE_PATH_CHECKED: "confirmed",
    })
    expect(vars.truenas_storage_apply).toBe(false)
    expect(vars.truenas_links_cabled).toBe(false)
    expect(vars.truenas_iscsi_sessions_checked).toBe(false)
    expect(vars.truenas_iscsi_storage_sessions_checked).toBe(false)
  })

  test("accepts both as a path", () => {
    expect(storageVars({ TRUENAS_ISCSI_PATH: "both" }).truenas_iscsi_path).toBe(
      "both",
    )
  })

  test.each(["vlan", ""])("rejects the unknown path '%s'", (path) => {
    expect(() => storageVars({ TRUENAS_ISCSI_PATH: path })).toThrow(
      /use mgmt, both, storage/,
    )
  })
})
