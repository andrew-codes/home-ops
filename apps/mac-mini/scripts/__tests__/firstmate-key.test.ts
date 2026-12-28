import { onePasswordConfiguration } from "@ha/configuration-1password"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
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

// Intent: the same, and that a run given every option reads nothing from 1Password (entry.test.ts):
// firstmate's line is then the one the Mac holds. ssh is a stand-in that runs the command in a
// folder standing in for the admin's home.
describe("a Mac mini deploy given a keys file", () => {
  const held = `restrict,from="10.2.0.70" ${FIRSTMATE_KEY} home-ops-firstmate:mac-mini`
  let dir: string
  const PATH = process.env.PATH

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mac-mini-held-line-"))
    mkdirSync(path.join(dir, ".ssh"))
    writeFileSync(path.join(dir, "operator.pub"), `${OPERATOR_KEY}\n`)
    // The stand-in's folder alone, so that a missing stand-in fails here and never runs the real ssh.
    process.env.PATH = dir
  })

  afterEach(() => {
    process.env.PATH = PATH
    rmSync(dir, { recursive: true, force: true })
  })

  const standInSsh = (body: string) => {
    writeFileSync(
      path.join(dir, "ssh"),
      `#!/bin/sh\nPATH=/usr/bin:/bin\n${body}\n`,
    )
    chmodSync(path.join(dir, "ssh"), 0o755)
  }

  const fromKeysFile = async (): Promise<string[]> => {
    let lines: string[] = []
    await withHost(
      // Every read fails, as 1Password does for a program that has no way into it.
      {
        get: async (name: string) => {
          throw new Error(`no 1Password here: ${name}`)
        },
      } as any,
      {
        host: "192.0.2.60",
        user: "andrew",
        sshPublicKeysFile: path.join(dir, "operator.pub"),
      },
      async (host) => {
        lines = [...host.secretVars.admin_ssh_public_keys]
      },
    )
    return lines
  }

  const runInHome = () =>
    standInSsh(
      `cd '${dir}' || exit 255\nfor command in "$@"; do :; done\nexec sh -c "$command"`,
    )

  it("keeps firstmate's line as the Mac holds it, and no other line from there", async () => {
    runInHome()
    const without = await fromKeysFile()
    writeFileSync(
      path.join(dir, ".ssh", "authorized_keys"),
      [
        `${FIRSTMATE_KEY} home-ops-firstmate:mac-mini`,
        `${OPERATOR_KEY}-removed-from-the-list`,
        held,
        "",
      ].join("\n"),
    )

    expect(await fromKeysFile()).toEqual([...without, held])
    expect(without).toContain(OPERATOR_KEY)
  })

  it("stops when the Mac's file cannot be read", async () => {
    standInSsh("exit 255")

    await expect(fromKeysFile()).rejects.toThrow("cannot be read")
  })
})
