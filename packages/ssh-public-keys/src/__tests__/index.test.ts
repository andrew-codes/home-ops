import {
  SshPublicKeyError,
  ansibleKeyList,
  encodeSshPublicKeysForPowerShell,
  firstmateKeyLine,
  jobLogin,
  joinSshPublicKeys,
  parseSshPublicKeyFields,
  parseSshPublicKeys,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "../index"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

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

  // Intent: the captain's 1Password app folded the line breaks of a four-key field into
  // one line, and the parser kept only the first key without an error. A run-together
  // line must stop the deploy, naming the field and line, with no key text.
  describe.each([
    ["spaces", " "],
    ["nothing", ""],
    ["a tab", "\t"],
  ])("keys joined by %s on one line", (_name, joiner) => {
    test.each([
      ["with comments", `${ED} first: one`, `${RSA} second's comment`],
      ["with no comments", ED, ECDSA],
    ])(
      "is refused %s, naming the field and line, without key text",
      (_label, first, second) => {
        const text = `${first}${joiner}${second}`
        const reason = message(() =>
          parseSshPublicKeys("proxmox-ssh-key/public", `${ED}\n${text}`),
        )
        expect(reason).toBe(
          "proxmox-ssh-key/public, line 2: the line holds more than one key run together; put each key on its own line",
        )
        expect(reason).not.toContain("AAAA")
      },
    )
  })

  test("a comment that only mentions a key type is not a second key", () => {
    expect(
      parseSshPublicKeys("f", `${ED} the ssh-rsa key of the old laptop`),
    ).toEqual([`${ED} the ssh-rsa key of the old laptop`])
  })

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

// A key whose framing is right and whose contents are not: the line a target
// would read back as present but could never authenticate.
const framed = (type: string, ...fields: Buffer[]): string => {
  const part = (b: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(b.length)
    return Buffer.concat([length, b])
  }
  return `${type} ${Buffer.concat([type, ...fields].map((f) => part(typeof f === "string" ? Buffer.from(f) : f))).toString("base64")}`
}

describe("base64 spelling", () => {
  // Intent: HOO-3, reject malformed key data before any write. OpenSSH refuses a
  // blob whose unused padding bits are not zero; Node decodes it anyway.
  test("rejects a key whose last character carries nonzero padding bits", () => {
    const data = ECDSA.split(" ")[1]
    expect(data.endsWith("=")).toBe(true)
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    const last = alphabet.indexOf(data[data.length - 2])
    const bent = data.slice(0, -2) + alphabet[last ^ 1] + "="
    expect(
      Buffer.from(bent, "base64").equals(Buffer.from(data, "base64")),
    ).toBe(true)
    expect(
      message(() => parseSshPublicKeys("f", `ecdsa-sha2-nistp256 ${bent}`)),
    ).toMatch(/not an OpenSSH public key/)
  })
})

describe("key data that is framed but unusable", () => {
  test.each([
    ["an ed25519 key of 31 bytes", framed("ssh-ed25519", Buffer.alloc(31, 7))],
    [
      "an ECDSA point off its curve",
      framed(
        "ecdsa-sha2-nistp256",
        Buffer.from("nistp256"),
        Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]),
      ),
    ],
    [
      "an ECDSA curve that does not match the type",
      framed(
        "ecdsa-sha2-nistp256",
        Buffer.from("nistp384"),
        Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]),
      ),
    ],
    [
      "an RSA modulus of 64 bits",
      framed(
        "ssh-rsa",
        Buffer.from([1, 0, 1]),
        Buffer.from([0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xf1]),
      ),
    ],
  ])("rejects %s, as ssh-keygen would", (_name, bad) => {
    expect(message(() => parseSshPublicKeys("f", `${ED}\n${bad}`))).toBe(
      "f, line 2: not an OpenSSH public key (expected: <type> <base64 key> [comment])",
    )
  })
})

describe("comments", () => {
  test.each([
    ["Jinja expression", "{{ 7 * 7 }}"],
    ["Jinja statement", "{% if x %}"],
    ["Jinja comment", "{# x #}"],
    ["shell and PowerShell syntax", "$(id) `x` $env:HOME \"q\" 'r'"],
    ["non-ASCII", "Andrew’s Mac — 日本"],
  ])("keeps a %s comment as data", (_name, comment) => {
    expect(parseSshPublicKeys("f", `${ED} ${comment}`)).toEqual([
      `${ED} ${comment}`,
    ])
  })

  test.each([
    ["a vertical tab", "\u000b"],
    ["a form feed", "\u000c"],
    ["a file separator", "\u001c"],
    ["a next-line character", "\u0085"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
    ["a NUL", "\u0000"],
  ])(
    "rejects %s inside a comment, which Python and PowerShell split on",
    (_name, ch) => {
      expect(message(() => parseSshPublicKeys("f", `${ED} a${ch}b`))).toBe(
        "f, line 1: the line holds a control or line-separator character",
      )
    },
  )
})

test("ansibleKeyList marks every line unsafe so a comment is never templated", () => {
  expect(ansibleKeyList([ED, `${RSA} {{ x }}`])).toEqual([
    { __ansible_unsafe: ED },
    { __ansible_unsafe: `${RSA} {{ x }}` },
  ])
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
  const destination = {
    destination: "root@target",
    host: { machine: "target", address: "target", hostKey: ED },
    // Answers nothing, as a machine that is off: no test here looks its name up.
    sshCommand: "true",
  }
  const keys = [`${ED} first`, RSA, ECDSA]

  // Intent: the captain's choice on HOO-5, "Try keys in separate connections before
  // deploying": a long list must not use up MaxAuthTries on one connection.
  test("tries each key's own public identity file alone, in list order", async () => {
    const tried: string[] = []
    await withSshPublicKeyIdentities(
      keys,
      "publickey",
      (select) =>
        select(async (args) => {
          expect(args.match(/IdentityFile=/g)).toHaveLength(1)
          expect(args).toContain("IdentitiesOnly=yes")
          expect(args).not.toContain("ControlPath")
          const file = /IdentityFile=(\S+)/.exec(args)?.[1] as string
          tried.push(readFileSync(file, "utf8").trim())
          return false
        }),
      destination,
    )
    expect(tried).toEqual(keys)
  })

  test("with a password allowed and no key accepted, the deploy offers the password and no key", async () => {
    const identity = await withSshPublicKeyIdentities(
      keys,
      "publickey,password",
      (select) => select(async () => false),
      destination,
    )
    expect(identity.found).toBe(false)
    expect(identity.sshCommonArgs).toContain("PubkeyAuthentication=no")
    expect(identity.sshCommonArgs).toContain(
      "PreferredAuthentications=password",
    )
    expect(identity.sshCommonArgs).not.toContain("IdentityFile")
  })

  test("with publickey only and no key accepted, the deploy offers the first key alone", async () => {
    const identity = await withSshPublicKeyIdentities(
      keys,
      "publickey",
      (select) => select(async () => false),
      destination,
    )
    expect(identity.found).toBe(false)
    expect(identity.sshCommonArgs.match(/IdentityFile=/g)).toHaveLength(1)
    expect(identity.sshCommonArgs).toContain("operator-1.pub")
  })

  // Intent: the review of HOO-5 (settings are the deploy play's own variables): the
  // deploy's Ansible settings travel as extra vars, so a playbook run inside `use`
  // for another host keeps the operator's own environment and ansible.cfg.
  test("returns the Ansible settings as play variables and leaves the process environment alone", async () => {
    const before = { ...process.env }
    let during: NodeJS.ProcessEnv = {}
    const identity = await withSshPublicKeyIdentities(
      keys,
      "publickey",
      async (select) => {
        const chosen = await select(async () => false)
        during = { ...process.env }
        return chosen
      },
      destination,
    )
    expect(during).toEqual(before)
    expect(identity.ansibleVars).toEqual({
      ansible_host_key_checking: "true",
      ansible_ssh_common_args: identity.sshCommonArgs,
      ansible_ssh_executable: "true",
      ansible_ssh_args: "-C -o ControlMaster=auto -o ControlPersist=60s",
      ansible_ssh_extra_args: "",
      ansible_sftp_extra_args: "",
      ansible_scp_extra_args: "",
      ansible_ssh_private_key_file: "/dev/null",
    })
    expect(process.env).toEqual(before)
  })

  // Intent: the review of HOO-5 (a new login must use the selected key only): the
  // options themselves isolate the target's authentication.
  test("the options name the selected key's agent, no certificates and IdentitiesOnly", async () => {
    const identity = await withSshPublicKeyIdentities(
      keys,
      "publickey",
      (select) => select(async () => false),
      destination,
    )
    expect(identity.sshCommonArgs).toContain("IdentitiesOnly=yes")
    expect(identity.sshCommonArgs).toMatch(/IdentityAgent=\S+\/a /)
    expect(identity.sshCommonArgs).toContain(
      "PubkeyAcceptedAlgorithms=-*-cert-v01@openssh.com",
    )
  })

  // Intent: the review of HOO-5: when the user's agent closes without answering, or
  // answers with garbage, ssh must get an answer and the deploy must survive.
  describe.each([
    ["closes without answering", () => undefined, [0, 0, 0, 5, 12, 0, 0, 0, 0]],
    [
      "closes in the middle of a reply",
      () => Buffer.from([0, 0, 0, 9, 12, 0, 0, 0, 1]),
      [0, 0, 0, 5, 12, 0, 0, 0, 0],
    ],
    [
      "sends a complete reply whose identities are missing",
      () => Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 1]),
      [0, 0, 0, 1, 5],
    ],
  ])("when the user's agent %s", (_name, answer, expected) => {
    test("the private agent still answers ssh", async () => {
      const directory = mkdtempSync(join(tmpdir(), "agent-"))
      const upstreamSocket = join(directory, "up")
      const upstream = net.createServer((connection) => {
        connection.once("data", () => {
          const reply = answer()
          if (reply) connection.write(reply)
          connection.end()
        })
      })
      await new Promise<void>((resolve) =>
        upstream.listen(upstreamSocket, resolve),
      )
      const ssh = join(directory, "ssh")
      writeFileSync(
        ssh,
        `#!/bin/sh\n[ "$1" = "-G" ] && echo "identityagent ${upstreamSocket}"\nexit 0\n`,
        { mode: 0o755 },
      )
      try {
        const reply = await withSshPublicKeyIdentities(
          keys,
          "publickey",
          async (select) => {
            // The agent of a refused first key is stopped, so ask the fallback
            // options' agent, which stays up.
            const identity = await select(async () => false)
            const agentSocket = /IdentityAgent=(\S+)/.exec(
              identity.sshCommonArgs,
            )?.[1] as string
            return new Promise<Buffer>((resolve, reject) => {
              const client = net.connect(agentSocket)
              client.setTimeout(3000, () =>
                reject(new Error("the private agent never replied")),
              )
              client.once("data", resolve)
              client.write(Buffer.from([0, 0, 0, 1, 11]))
            })
          },
          { ...destination, sshCommand: ssh },
        )
        expect([...reply]).toEqual(expected)
      } finally {
        upstream.close()
        rmSync(directory, { recursive: true, force: true })
      }
    })
  })

  test("removes the key files after use", async () => {
    let file = ""
    await withSshPublicKeyIdentities(
      keys,
      "publickey",
      (select) =>
        select(async (args) => {
          file = /IdentityFile=(\S+)/.exec(args)?.[1] as string
          expect(existsSync(file)).toBe(true)
          return false
        }),
      destination,
    )
    expect(existsSync(file)).toBe(false)
  })
})

describe("probeSshLogin", () => {
  // A stand-in ssh records its arguments and prints the -v log the test gives, so
  // the probe reads real process output.
  const withStandInSsh = async (
    exitCode: number,
    log: string,
    run: (ssh: string, recorded: () => string[]) => Promise<void>,
  ): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), "stand-in-ssh-"))
    const argsFile = join(directory, "args.txt")
    const ssh = join(directory, "ssh")
    writeFileSync(
      ssh,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsFile}\ncat >&2 <<'EOF'\n${log}\nEOF\nexit ${exitCode}\n`,
      { mode: 0o755 },
    )
    try {
      await run(ssh, () => readFileSync(argsFile, "utf8").trim().split("\n"))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
  // The fingerprints come from ssh-keygen, not from the code under test.
  const keyDirectory = mkdtempSync(join(tmpdir(), "probe-keys-"))
  afterAll(() => rmSync(keyDirectory, { recursive: true, force: true }))
  const fingerprintOfFile = (file: string): string =>
    execFileSync("ssh-keygen", ["-lf", file], { encoding: "utf8" }).split(
      " ",
    )[1]
  const selectedFile = join(keyDirectory, "operator-2.pub")
  const otherFile = join(keyDirectory, "other.pub")
  for (const name of ["operator-2", "other"]) {
    execFileSync("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(keyDirectory, name),
    ])
  }
  const selected = fingerprintOfFile(selectedFile)
  const other = fingerprintOfFile(otherFile)
  const args = `-o IdentitiesOnly=yes -o IdentityFile=${selectedFile}`
  const accepted = (fingerprint: string, how = "agent") =>
    `debug1: Server accepts key: somekey ED25519 ${fingerprint} ${how}\nAuthenticated to host ([10.0.0.1]:22) using "publickey".`

  test("is true when one fresh non-interactive connection logs in with the selected identity", async () => {
    await withStandInSsh(0, accepted(selected), async (ssh, recorded) => {
      await expect(
        probeSshLogin("root@10.0.0.1", `${args} -o ControlPath=/s/m`, {
          sshCommand: ssh,
        }),
      ).resolves.toBe(true)
      const given = recorded()
      expect(given).toEqual(
        expect.arrayContaining([
          "BatchMode=yes",
          "ControlPath=none",
          "ControlMaster=no",
          "root@10.0.0.1",
          "exit",
        ]),
      )
      expect(given).not.toContain("ControlPath=/s/m")
    })
  })

  // Intent: the captain's choice, "have deploys ignore other keys": a login the
  // user's own configuration made with another identity must not count.
  test("is false when the server accepted a different identity than the selected one", async () => {
    await withStandInSsh(0, accepted(other), async (ssh) => {
      await expect(
        probeSshLogin("root@10.0.0.1", args, { sshCommand: ssh }),
      ).resolves.toBe(false)
    })
  })

  test("is false when the last accepted identity is another one, after the selected was refused", async () => {
    await withStandInSsh(
      0,
      `debug1: Server accepts key: x ED25519 ${selected} agent\nreset\n${accepted(other)}`,
      async (ssh) => {
        await expect(
          probeSshLogin("root@10.0.0.1", args, { sshCommand: ssh }),
        ).resolves.toBe(false)
      },
    )
  })

  // Intent: the review of HOO-5: a selected key whose private half is a file under
  // its usual name is accepted under that name; the login still counts.
  test("is true when the accepted key is the selected one, whatever file or agent held it", async () => {
    await withStandInSsh(0, accepted(selected, "explicit"), async (ssh) => {
      await expect(
        probeSshLogin("root@10.0.0.1", args, { sshCommand: ssh }),
      ).resolves.toBe(true)
    })
  })

  test("is false when ssh is rejected", async () => {
    await withStandInSsh(255, "Permission denied (publickey).", async (ssh) => {
      await expect(
        probeSshLogin("root@10.0.0.1", args, { sshCommand: ssh }),
      ).resolves.toBe(false)
    })
  })

  test("is false when ssh exits cleanly without a public key login", async () => {
    await withStandInSsh(
      0,
      'Authenticated to host using "password".',
      async (ssh) => {
        await expect(
          probeSshLogin("root@10.0.0.1", args, { sshCommand: ssh }),
        ).resolves.toBe(false)
      },
    )
  })

  test("throws when the options name no identity file", async () => {
    await expect(
      probeSshLogin("root@10.0.0.1", "-o IdentitiesOnly=yes"),
    ).rejects.toThrow("identity file")
  })
})

// HOO-1197: the Mac mini and Windows targets "must accept that file", the known_hosts a reviewed job is
// given, "without weakening an SSH check": half a login must not fall back to the account's own files.
describe("jobLogin", () => {
  const names = ["HOME_OPS_KNOWN_HOSTS", "HOME_OPS_IDENTITY"] as const
  const saved = names.map((name) => process.env[name])
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "job-login-"))
    names.forEach((name) => delete process.env[name])
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    names.forEach((name, at) => {
      if (saved[at] === undefined) delete process.env[name]
      else process.env[name] = saved[at]
    })
  })
  const identity = (text: string) => {
    const file = join(dir, "identity.pub")
    writeFileSync(file, text)
    return file
  }

  it("is absent in a run that is no reviewed job", () => {
    expect(jobLogin()).toBeUndefined()
  })

  it("names the job's known_hosts file and reads the public half of its key", () => {
    process.env.HOME_OPS_KNOWN_HOSTS = join(dir, "known_hosts")
    process.env.HOME_OPS_IDENTITY = identity(`${ED}\n`)
    expect(jobLogin()).toEqual({
      knownHostsFile: join(dir, "known_hosts"),
      keys: [ED],
    })
  })

  it.each(names)("refuses a job that was given only %s", (name) => {
    process.env[name] = identity(`${ED}\n`)
    expect(() => jobLogin()).toThrow("needs both")
  })

  it("refuses an identity that is no public key", () => {
    process.env.HOME_OPS_KNOWN_HOSTS = join(dir, "known_hosts")
    process.env.HOME_OPS_IDENTITY = identity("not a key\n")
    expect(() => jobLogin()).toThrow("HOME_OPS_IDENTITY")
  })
})

// HOO-1148: "keep the new keys through Mac mini deploys" and "keep old logins". A deploy writes this
// line into the whole key list, so a saved value that is no usable key must stop it.
describe("firstmateKeyLine", () => {
  const saved = (key: string) => async (name: string) =>
    name === "firstmate-vm/ip" ? "192.0.2.5" : key

  it("limits the saved key to firstmate's address", async () => {
    await expect(firstmateKeyLine(saved(ED), "mac-mini")).resolves.toBe(
      `restrict,from="192.0.2.5" ${ED} home-ops-firstmate:mac-mini`,
    )
  })

  it.each([
    ["cut short", "ssh-ed25519 AAAA"],
    ["another type", RSA],
    ["two keys", `${ED}\n${sk()}`],
  ])("refuses a saved key that is %s", async (_, key) => {
    await expect(firstmateKeyLine(saved(key), "mac-mini")).rejects.toThrow(
      SshPublicKeyError,
    )
  })

  // Intent: the same limit; a vault value that is no address must not reach the from option.
  it("refuses an address that is not IPv4, naming the item", async () => {
    const get = async (name: string) =>
      name === "firstmate-vm/ip" ? "firstmate.local" : ED

    await expect(firstmateKeyLine(get, "mac-mini")).rejects.toThrow(
      "firstmate-vm/ip: must be an IPv4 address",
    )
  })
})
