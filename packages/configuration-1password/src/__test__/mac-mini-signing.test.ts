import { onePasswordConfiguration, toOnePasswordReference } from ".."

// Intent: the Mac mini crew key is restored from its own optional 1Password item.
it("registers the Mac mini's dedicated crew signing item", () => {
  const name = "mac-mini-crew-signing/private-key"
  expect(onePasswordConfiguration.getNames()).toContain(name)
  expect(toOnePasswordReference(name, "home-ops")).toBe(
    "op://home-ops/mac-mini-crew-signing/private-key",
  )
})
