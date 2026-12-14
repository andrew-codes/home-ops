import {
  SshPublicKeyError,
  encodeSshPublicKeysForPowerShell,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
  withSshPublicKeyIdentities,
} from "../index"
import { existsSync, readFileSync } from "node:fs"

// Disposable keys made with ssh-keygen for these tests; no private half is kept.
const ED =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto"
const RSA =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCqHiY9KVLphMgroPvH7RwQigIhgerD3/CRGm8+71eBSwjeNhbUD1Clb/Cib33SxIWFscl8ylp4CusNpBU0Pb8/5d8G0MdE9+X2hLlh27Ot8ksLeTVwk3XXy4wYNtz5wmKP0y3tZLaG9X+1txasCL8AvWFQvsSN8tev/Qv1NrbmNWl7w0DlHwMjzYU0t54dubMJyol5eWrPcwgAdP4gwpS/royK0PBdGl6mw8kezeZtpR36JAj006NUBEJeGPHcLAeWPSssWUkM5eEiqmj1UslYYrVtK+zBX/s9UoBEj5J3kE2gfGJyg713NBMYD5nr8b+AyV72F0283Qe4c13/IdrP"
const ECDSA =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4="

const sk = (): string => {
  const type = "sk-ssh-ed25519@openssh.com"
  const length = Buffer.alloc(4)
  length.writeUInt32BE(type.length)
  const field = (n: number): Buffer =>
    Buffer.concat([Buffer.from([0, 0, 0, n]), Buffer.alloc(n)])
  return `${type} ${Buffer.concat([length, Buffer.from(type), field(32), field(8)]).toString("base64")}`
}

const message = (fn: () => unknown): string => {
  try {
    fn()
  } catch (error) {
    return (error as Error).message
  }
  return ""
}

describe("parseSshPublicKeys", () => {
  test("a field with one key behaves as before, trailing newline or not", () => {
    expect(parseSshPublicKeys("f", `${ED} me@host\n`)).toEqual([
      `${ED} me@host`,
    ])
    expect(parseSshPublicKeys("f", ED)).toEqual([ED])
  })

  test("accepts LF and CRLF, ignores blank lines and trims each line, keeping order", () => {
    expect(
      parseSshPublicKeys(
        "f",
        `\r\n  ${RSA} a b  \r\n\r\n\t${ED} c\n\n${ECDSA}\n`,
      ),
    ).toEqual([`${RSA} a b`, `${ED} c`, ECDSA])
  })

  test("keeps the first line of a key repeated under another comment", () => {
    expect(
      parseSshPublicKeys("f", `${ED} first\n${RSA}\n${ED} second\n${ED}`),
    ).toEqual([`${ED} first`, RSA])
  })

  test("keeps colons, apostrophes and quotes in a comment, and whitespace inside it", () => {
    const line = `${ED} andrew's key: laptop "work"  2026`
    expect(parseSshPublicKeys("f", line)).toEqual([line])
  })

  test("accepts a security key type", () => {
    expect(parseSshPublicKeys("f", sk())).toEqual([sk()])
  })

  test.each([
    ["empty", ""],
    ["undefined", undefined],
    ["blank lines", " \r\n\t\n"],
  ])("rejects a required field that is %s", (_name, value) => {
    expect(() => parseSshPublicKeys("dev/ssh-key/public", value)).toThrow(
      "dev/ssh-key/public: holds no public key",
    )
  })

  test.each([
    ["a private key header", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["an unknown type", `ssh-foo ${ED.split(" ")[1]}`],
    ["a key with options", `command="x" ${ED}`],
    ["a type that does not match its data", `ssh-rsa ${ED.split(" ")[1]}`],
    ["a truncated key", ED.slice(0, 60)],
    ["a type alone", "ssh-ed25519"],
    ["data that is not base64", "ssh-ed25519 !!!!"],
  ])(
    "rejects %s, naming the field and the line but never its contents",
    (_n, bad) => {
      const text = message(() =>
        parseSshPublicKeys("f", `${ED}\n\n${bad}\n${RSA}`),
      )
      expect(text).toBe(
        "f, line 3: not an OpenSSH public key (expected: <type> <base64 key> [comment])",
      )
    },
  )

  test("the error carries the field and line", () => {
    try {
      parseSshPublicKeys("f", `${ED}\nnope`)
      throw new Error("expected a throw")
    } catch (error) {
      expect(error).toBeInstanceOf(SshPublicKeyError)
      expect((error as SshPublicKeyError).field).toBe("f")
      expect((error as SshPublicKeyError).line).toBe(2)
    }
  })

  // Bounded check: every list of one to three keys, in every order and with a
  // repeat, under each line ending and padding, yields the distinct keys in
  // first-seen order.
  test("bounded: every ordering of one to three keys, repeats, endings and padding", () => {
    const pool = [ED, RSA, ECDSA]
    const endings = ["\n", "\r\n"]
    const pads = ["", "  ", "\t"]
    let cases = 0
    const lists: string[][] = []
    const build = (current: string[]): void => {
      if (current.length > 0) lists.push(current)
      if (current.length === 4) return
      for (const key of pool) build([...current, key])
    }
    build([])
    for (const list of lists) {
      for (const eol of endings) {
        for (const pad of pads) {
          for (const trailing of ["", eol, eol + eol]) {
            const text =
              list.map((k) => `${pad}${k} c${pad}`).join(eol) + trailing
            const expected = [...new Set(list)].map((k) => `${k} c`)
            expect(parseSshPublicKeys("f", text)).toEqual(expected)
            cases++
          }
        }
      }
    }
    expect(cases).toBe(lists.length * 2 * 3 * 3)
  })
})

test("rejects a comment that a template would evaluate", () => {
  expect(message(() => parseSshPublicKeys("f", `${ED} x {{ y }}`))).toBe(
    "f, line 1: the comment holds a template marker ({{, {% or {#)",
  )
})

describe("parseSshPublicKeyFields", () => {
  test("flattens fields in order and drops a key another field repeats", () => {
    expect(
      parseSshPublicKeyFields([
        { field: "a", value: `${ED} one\n${RSA}` },
        { field: "b", value: `${RSA} again\n${ECDSA}` },
      ]),
    ).toEqual([`${ED} one`, RSA, ECDSA])
  })

  test("names the field that is empty", () => {
    expect(() =>
      parseSshPublicKeyFields([
        { field: "a", value: ED },
        { field: "b", value: "" },
      ]),
    ).toThrow("b: holds no public key")
  })
})

test("encodeSshPublicKeysForPowerShell keeps quotes and non-ASCII in data only", () => {
  const keys = [`${ED} Andrew's laptop: “main”`, RSA]
  const encoded = encodeSshPublicKeysForPowerShell(keys)
  expect(encoded).toMatch(/^[A-Za-z0-9+/=]+$/)
  expect(Buffer.from(encoded, "base64").toString("utf8").split("\n")).toEqual(
    keys,
  )
})

test("joinSshPublicKeys joins with newlines", () => {
  expect(joinSshPublicKeys([ED, RSA])).toBe(`${ED}\n${RSA}`)
})

describe("withSshPublicKeyIdentities", () => {
  test("offers one public identity file per key, pinned, and removes them after", async () => {
    let paths: string[] = []
    const args = await withSshPublicKeyIdentities(
      [`${ED} a: b`, RSA],
      "publickey,password",
      async (sshCommonArgs) => {
        paths = [...sshCommonArgs.matchAll(/IdentityFile=(\S+)/g)].map(
          (m) => m[1],
        )
        expect(paths.map((p) => readFileSync(p, "utf8"))).toEqual([
          `${ED} a: b\n`,
          `${RSA}\n`,
        ])
        return sshCommonArgs
      },
    )
    expect(args).toContain("PreferredAuthentications=publickey,password")
    expect(args).toContain("IdentitiesOnly=yes")
    expect(paths).toHaveLength(2)
    expect(paths.some((p) => existsSync(p))).toBe(false)
  })
})
