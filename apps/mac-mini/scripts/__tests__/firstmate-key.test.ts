import { onePasswordConfiguration } from "@ha/configuration-1password"
import { withHost } from "../host"

jest.mock("../host-trust", () => ({
  ...jest.requireActual("../host-trust"),
  rememberHostKey: jest.fn(),
}))
// The sign-in itself, against a real sshd, is tested in @ha/ssh-public-keys.
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  withSshPublicKeyIdentities: async (
    _keys: unknown,
    _methods: unknown,
    use: (select: unknown) => unknown,
  ) => use(async () => ({ found: true, ansibleVars: {} })),
}))

// Disposable keys made with ssh-keygen; the private halves were discarded.
const OPERATOR_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop"
const FIRSTMATE_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGrA+WZ67ijH3zGgJZTlZuezOqGvT6qn4plZP0pbY+Fb"

const values: Record<string, string> = {
  "mac-mini/ip": "10.2.0.60",
  "mac-mini/username": "andrew",
  "firstmate-vm/ip": "10.2.0.70",
  "firstmate-vm/public": OPERATOR_KEY,
}

// Serves the listed names alone, and fails on a missing item with op's words.
const api = (held: Record<string, string>) =>
  ({
    get: async (name: string) => {
      const listed: ReadonlyArray<string> = onePasswordConfiguration.getNames()
      if (!listed.includes(name)) {
        throw new Error(`Configuration value not found, ${name}.`)
      }
      if (held[name] === undefined) {
        throw new Error(
          `[ERROR] "${name.split("/")[0]}" isn't an item in the "home-ops" vault.`,
        )
      }
      return held[name]
    },
  }) as any

const authorized = async (configuration: any): Promise<string[]> => {
  let lines: string[] = []
  await withHost(configuration, undefined, async (host) => {
    lines = [...host.secretVars.admin_ssh_public_keys]
  })
  return lines
}

// Intent: "keep the new keys through Mac mini deploys". The play writes authorized_keys
// from this list exactly.
describe("firstmate's own key through a Mac mini deploy", () => {
  it("is listed, limited to firstmate's address, beside every key already allowed", async () => {
    const before = await authorized(api(values))

    const after = await authorized(
      api({ ...values, "mac-mini-firstmate-ssh/public key": FIRSTMATE_KEY }),
    )

    expect(after).toEqual([
      ...before,
      `restrict,from="10.2.0.70" ${FIRSTMATE_KEY} home-ops-firstmate:mac-mini`,
    ])
    expect(before).toContain(OPERATOR_KEY)
  })

  it("stops the deploy when the key cannot be read, so it is never dropped", async () => {
    const configuration = api(values)
    const get = configuration.get
    configuration.get = async (name: string) => {
      if (name === "mac-mini-firstmate-ssh/public key") {
        throw new Error("[ERROR] authorization timeout")
      }
      return get(name)
    }

    await expect(authorized(configuration)).rejects.toThrow(
      "authorization timeout",
    )
  })
})
