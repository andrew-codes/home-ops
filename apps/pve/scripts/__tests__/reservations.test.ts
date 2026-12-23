import { readReservations } from "../reservations"

// Intent: HOO-529 part form-cluster, review finding reservation controller trust. The cluster
// check reads the router's reservations only from a controller whose certificate is pinned.
describe("readReservations", () => {
  test("refuses to read the router without UNIFI_TLS_FINGERPRINT", async () => {
    const get = jest.fn()
    await expect(
      readReservations({ get } as never, ["192.0.2.5"], {}),
    ).rejects.toThrow("UNIFI_TLS_FINGERPRINT is not set")
    expect(get).not.toHaveBeenCalled()
  })
})
