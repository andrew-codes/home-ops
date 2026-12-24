import { readReservations } from "../reservations"

// Intent: HOO-612 finding unifi-pin. The cluster check reads the router's reservations only from a
// controller whose certificate matches the fingerprint saved from the controller's own page.
describe("readReservations", () => {
  test("refuses to read the router when no fingerprint is saved, even with one in the environment", async () => {
    const get = jest.fn(async (name: string) =>
      name === "unifi/tls-fingerprint" ? "" : "stand-in",
    )
    await expect(
      readReservations({ get } as never, ["192.0.2.5"], {
        UNIFI_TLS_FINGERPRINT: "00".repeat(32),
      }),
    ).rejects.toThrow("unifi/tls-fingerprint")
    expect(get).toHaveBeenCalledTimes(1)
  })

  test("refuses an environment fingerprint that is not the saved one before it logs in", async () => {
    const get = jest.fn(async (name: string) =>
      name === "unifi/tls-fingerprint" ? "aa".repeat(32) : "stand-in",
    )
    await expect(
      readReservations({ get } as never, ["192.0.2.5"], {
        UNIFI_TLS_FINGERPRINT: "bb".repeat(32),
      }),
    ).rejects.toThrow("differs from the fingerprint saved")
    expect(get).toHaveBeenCalledTimes(1)
  })
})
