import { keyringPasswordBase64, phoneUnlockKey } from "../keyring"

// A fixed seed (mulberry32), so every run tries the same cases.
const generator = (seed: number) => {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n: number) => Math.floor(next() * n)
  const pick = <T>(items: readonly T[]): T => items[below(items.length)]
  return { below, pick }
}

// An ed25519 public key in OpenSSH's wire form: the type and 32 bytes, each length-prefixed.
const ed25519 = (bytes: number[]): string =>
  `ssh-ed25519 ${Buffer.from([
    ...[0, 0, 0, 11],
    ...Buffer.from("ssh-ed25519"),
    ...[0, 0, 0, 32],
    ...bytes,
  ]).toString("base64")}`

// Intent: the brief, the phone's key is added "so that key can do nothing else": whatever the
// field holds, what deploy gets is one bare key that does not also log the operator in, or nothing.
describe("phoneUnlockKey", () => {
  it("returns the one new key of the field, or refuses the field, whatever it holds", () => {
    const random = generator(20261216)
    const key = () => ed25519(Array.from({ length: 32 }, () => random.below(256)))
    let accepted = 0
    for (let run = 0; run < 500; run++) {
      const operator = key()
      const phone = key()
      const other = key()
      const comment = () =>
        random.pick(["", " iPhone", ' a "quoted" {{ x }}', " restrict", "\t#"])
      const lines = Array.from({ length: 1 + random.below(3) }, () =>
        random.pick([
          { text: phone + comment(), key: phone },
          { text: `  ${phone}${comment()}  `, key: phone },
          { text: phone + comment(), key: phone },
          { text: other + comment(), key: other },
          { text: operator + comment(), key: operator },
          { text: "", key: undefined },
          { text: `command="/bin/sh" ${phone}`, key: null },
          { text: `no-pty,permitopen="*:22" ${phone}`, key: null },
          { text: "# the phone", key: null },
          { text: "-----BEGIN OPENSSH PRIVATE KEY-----", key: null },
          { text: `${phone} ${other}`, key: null },
          { text: phone.slice(0, -8), key: null },
        ]),
      )
      const field = lines.map((line) => line.text).join(random.pick(["\n", "\r\n", "\r"]))
      const keys = new Set(lines.map((line) => line.key).filter((k) => k !== undefined))
      const [only] = [...keys]
      const good = keys.size === 1 && only !== null && only !== operator

      if (good) {
        accepted++
        expect([field, phoneUnlockKey(field, [`${operator} laptop`])]).toEqual([field, only])
      } else {
        expect(() => phoneUnlockKey(field, [`${operator} laptop`])).toThrow(
          /firstmate-vm\/phone-unlock-key/,
        )
      }
    }
    // Both answers were really tried.
    expect(accepted).toBeGreaterThan(50)
    expect(accepted).toBeLessThan(400)
  })
})

// Intent: the brief, the password in the host file is the one saved in 1Password.
describe("keyringPasswordBase64", () => {
  it("keeps every byte of a one-line password", () => {
    const random = generator(20261216)
    const characters = [..."abcXYZ019 \t\"'`\\$%{}|&;<>#=!~é€😀\u0000 "]
    for (let run = 0; run < 500; run++) {
      const password = Array.from({ length: 1 + random.below(40) }, () =>
        random.pick(characters),
      ).join("")
      const encoded = keyringPasswordBase64(password)

      expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
      expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(password)
    }
  })

  it("refuses a line break without repeating the password", () => {
    for (const password of ["one\ntwo", "one\r", "\none"]) {
      expect(() => keyringPasswordBase64(password)).toThrow(
        'Configuration value "firstmate-vm/keyring-password" must be one line.',
      )
    }
  })
})
