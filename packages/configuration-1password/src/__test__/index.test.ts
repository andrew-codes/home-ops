import { execFile } from "node:child_process"
import { env } from "node:process"

jest.mock("node:child_process", () => ({
  execFile: jest.fn(),
}))

const mockedExecFile = execFile as unknown as jest.Mock

describe("toOnePasswordReference", () => {
  test("Maps a two-part secret name to item and field.", async () => {
    const { toOnePasswordReference } = await import("..")
    expect(toOnePasswordReference("k8s/ip", "my-vault")).toEqual(
      "op://my-vault/k8s/ip",
    )
  })

  test("Maps a three-part secret name by joining all but last with dashes as item.", async () => {
    const { toOnePasswordReference } = await import("..")
    expect(toOnePasswordReference("nas/openclaw/username", "my-vault")).toEqual(
      "op://my-vault/nas-openclaw/username",
    )
  })

  test("Maps a single-part secret name to item with credential field.", async () => {
    const { toOnePasswordReference } = await import("..")
    expect(toOnePasswordReference("tsauthkey", "my-vault")).toEqual(
      "op://my-vault/tsauthkey/credential",
    )
  })

  // The field the production vault already holds.
  test("Leaves the file extension out of the field.", async () => {
    const { toOnePasswordReference } = await import("..")
    expect(
      toOnePasswordReference("tunnel-credentials/credentials.json", "my-vault"),
    ).toEqual("op://my-vault/tunnel-credentials/credentials")
  })
})

describe("createOnePasswordConfigurationApi", () => {
  beforeEach(() => {
    env["OP_VAULT"] = "test-vault"
    mockedExecFile.mockReset()
  })

  afterEach(() => {
    delete env["OP_VAULT"]
  })

  test("Calls op read with the correct 1Password reference.", async () => {
    mockedExecFile.mockImplementation((_file, _args, callback) => {
      callback(null, { stdout: "192.168.1.1", stderr: "" })
    })
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi(["k8s/ip"] as const)

    await api.get("k8s/ip")

    expect(mockedExecFile).toHaveBeenCalledWith(
      "op",
      ["read", "--no-newline", "op://test-vault/k8s/ip"],
      expect.any(Function),
    )
  })

  test("Returns the value from op read.", async () => {
    mockedExecFile.mockImplementation((_file, _args, callback) => {
      callback(null, { stdout: "192.168.1.1", stderr: "" })
    })
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi(["k8s/ip"] as const)

    const result = await api.get("k8s/ip")

    expect(result).toEqual("192.168.1.1")
  })

  test("Throws when OP_VAULT environment variable is not set.", async () => {
    delete env["OP_VAULT"]
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi(["k8s/ip"] as const)

    await expect(api.get("k8s/ip")).rejects.toThrow(
      "OP_VAULT environment variable is not set.",
    )
  })

  test("Throws when op CLI returns an error.", async () => {
    mockedExecFile.mockImplementation((_file, _args, callback) => {
      callback(new Error("item not found"), "", "item not found")
    })
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi(["k8s/ip"] as const)

    await expect(api.get("k8s/ip")).rejects.toThrow("item not found")
  })

  test("getNames returns the provided secret names.", async () => {
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi([
      "k8s/ip",
      "github/token",
    ] as const)

    expect(api.getNames()).toEqual(["k8s/ip", "github/token"])
  })

  test("set throws not implemented.", async () => {
    const createOnePasswordConfigurationApi = (await import("..")).default
    const api = createOnePasswordConfigurationApi(["k8s/ip"] as const)

    await expect(api.set("k8s/ip", "value")).rejects.toThrow("Not implemented")
  })
})

describe("the firstmate VM's items", () => {
  test("are readable names that map to the firstmate-vm item and its fields.", async () => {
    const { onePasswordConfiguration, toOnePasswordReference } = await import(
      ".."
    )
    const names = [
      "ip",
      "username",
      "password",
      "public",
      "tailscale-auth-key",
      "truenas-username",
      "truenas",
      "keyring-password",
      "phone-unlock-key",
      "grafana-token",
    ].map((field) => `firstmate-vm/${field}`)

    for (const name of names) {
      expect(onePasswordConfiguration.getNames()).toContain(name)
      expect(toOnePasswordReference(name, "home-ops")).toEqual(
        `op://home-ops/${name}`,
      )
    }
  })
})

describe("windows-dev's Tailscale auth key", () => {
  // Intent, the user's words: "Use the tailscale item with field auth-key. I don't
  // want another duplicated secret for it."
  test("is the auth-key field of the tailscale item, with no second copy.", async () => {
    const { onePasswordConfiguration, toOnePasswordReference } = await import(
      ".."
    )
    const name = "tailscale/auth-key"

    expect(onePasswordConfiguration.getNames()).toContain(name)
    expect(onePasswordConfiguration.getNames()).not.toContain(
      "windows-dev/tailscale-auth-key",
    )
    expect(toOnePasswordReference(name, "home-ops")).toEqual(
      "op://home-ops/tailscale/auth-key",
    )
  })
})

describe("windows-dev's crew signing key", () => {
  // Intent, the user's choice: restore the key from 1Password, so the GitHub
  // registration survives a rebuild.
  test("is the crew-signing-key field of the windows-dev item.", async () => {
    const { onePasswordConfiguration, toOnePasswordReference } = await import(
      ".."
    )
    const name = "windows-dev/crew-signing-key"

    expect(onePasswordConfiguration.getNames()).toContain(name)
    expect(toOnePasswordReference(name, "home-ops")).toEqual(
      "op://home-ops/windows-dev/crew-signing-key",
    )
  })
})

describe("the backups deploy's items", () => {
  test("are the three names apps/backups reads, in the generator's item and field layout.", async () => {
    const { onePasswordConfiguration, toOnePasswordReference } = await import(
      ".."
    )
    const references = {
      "backup/config": "op://home-ops/backup/config",
      "backup/ssh-key/private": "op://home-ops/backup-ssh-key/private",
      "backup/nas/ssh-key/private": "op://home-ops/backup-nas-ssh-key/private",
    }

    for (const [name, reference] of Object.entries(references)) {
      expect(onePasswordConfiguration.getNames()).toContain(name)
      expect(toOnePasswordReference(name, "home-ops")).toEqual(reference)
    }
    expect(onePasswordConfiguration.getNames()).not.toContain(
      "backup/ssh-key/public",
    )
  })
})
