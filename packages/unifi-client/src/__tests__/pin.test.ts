import { trustedFingerprint } from "../pin"

// Intent: HOO-612 finding unifi-pin. A reservation is trusted only from a controller whose
// certificate matches the fingerprint saved from the controller's own page.
const SAVED =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"
const SAME = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899"

describe("trustedFingerprint", () => {
  test("returns the saved fingerprint in one form, with or without a matching environment value", () => {
    expect(trustedFingerprint(SAVED, undefined)).toBe(SAME)
    expect(trustedFingerprint(SAVED, "")).toBe(SAME)
    expect(trustedFingerprint(SAVED, SAME.toUpperCase())).toBe(SAME)
  })

  test.each([[undefined], [""], [" "], ["AA:BB"], ["not a fingerprint"]])(
    "refuses a saved fingerprint of %p, however the environment is set",
    (saved) => {
      expect(() => trustedFingerprint(saved, SAME)).toThrow(
        /unifi\/tls-fingerprint/,
      )
    },
  )

  test("refuses an environment value that differs from the saved one", () => {
    expect(() => trustedFingerprint(SAVED, "00".repeat(32))).toThrow(
      /differs from the fingerprint saved/,
    )
  })
})
