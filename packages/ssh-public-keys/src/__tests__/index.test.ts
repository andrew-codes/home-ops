import {
  SshPublicKeyError,
  ansibleKeyList,
  encodeSshPublicKeysForPowerShell,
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
  statSync,
  writeFileSync,
} from "node:fs"
import { execFile, spawnSync } from "node:child_process"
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

// A user's ssh configuration for the real ssh client: the wrapper makes every ssh call
// read `config` first; a later -F (the deploy's own) replaces it, as it does for a user.
const withUserSsh = async <T>(
  config: string,
  run: (sshCommand: string) => Promise<T>,
): Promise<T> => {
  const directory = mkdtempSync(join(tmpdir(), "user-ssh-"))
  const configPath = join(directory, "config")
  writeFileSync(configPath, config)
  const wrapper = join(directory, "ssh")
  writeFileSync(wrapper, `#!/bin/sh\nexec ssh -F ${configPath} "$@"\n`, {
    mode: 0o755,
  })
  try {
    return await run(wrapper)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const ssh = (
  sshCommand: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string }> =>
  new Promise((resolve) => {
    execFile(sshCommand, args, (error, stdout) =>
      resolve({ ok: error === null, stdout: String(stdout) }),
    )
  })

const plainConfig = "Host target\n  HostName 127.0.0.1\n  Port 1\n"

// A stand-in ansible-config answers `dump --only-changed` with the text the test
// gives, so the check does not depend on the machine's own Ansible settings.
const withAnsibleConfig = async (
  changed: string | { exitCode: number },
  run: () => Promise<void>,
): Promise<void> => {
  const directory = mkdtempSync(join(tmpdir(), "stand-in-ansible-"))
  const body =
    typeof changed === "string"
      ? `cat <<'EOF'\n${changed}\nEOF\n`
      : `exit ${changed.exitCode}\n`
  writeFileSync(join(directory, "ansible-config"), `#!/bin/sh\n${body}`, {
    mode: 0o755,
  })
  const path = process.env.PATH
  process.env.PATH = `${directory}:${path}`
  try {
    await run()
  } finally {
    process.env.PATH = path
    rmSync(directory, { recursive: true, force: true })
  }
}

const withDeploy = <T>(
  keys: ReadonlyArray<string>,
  preferred: string,
  use: Parameters<typeof withSshPublicKeyIdentities<T>>[2],
  config = plainConfig,
  ansible = "ssh:\n___\nhost_key_checking(env) = false",
): Promise<T> => {
  let result: Promise<T> | undefined
  return withAnsibleConfig(ansible, async () => {
    await withUserSsh(config, async (sshCommand) => {
      result = withSshPublicKeyIdentities(keys, preferred, use, {
        destination: "root@target",
        sshCommand,
      })
      await result
    })
  }).then(() => result as Promise<T>)
}

describe("withSshPublicKeyIdentities", () => {
  // Intent: HOO-22's findings - Ansible adds its own ssh options before these, so a
  // deploy whose setting offers another key or session cannot be pinned, and one that
  // cannot be read is not run.
  test.each([
    ["ssh_args", "-o IdentityFile=/home/u/.ssh/other"],
    ["ssh_args", "-F /home/u/ansible-ssh-config"],
    ["ssh_args", "-o ControlPath=/tmp/shared-%C"],
    ["ssh_args", "-C -o IdentitiesOnly=no"],
    ["ssh_args", "-oIdentitiesOnly=no"],
    ["ssh_args", "-S /tmp/shared-socket"],
    ["ssh_extra_args", "-i /home/u/.ssh/other"],
    ["ssh_executable", "/usr/local/bin/other-ssh"],
    ["private_key_file", "/home/u/.ssh/other"],
  ])(
    "refuses a deploy whose ansible configuration sets %s to %s",
    async (option, value) => {
      await expect(
        withDeploy(
          [ED],
          "publickey",
          async () => "used",
          plainConfig,
          `ssh:\n___\n${option}(/etc/ansible/ansible.cfg) = ${value}`,
        ),
      ).rejects.toThrow(new RegExp(`sets ${option}`))
    },
  )

  // Intent: HOO-22's finding - settings the deploy overrides (its own common args and
  // ControlPath) and harmless ssh_args keep working.
  test("allows ansible's usual ssh_args, a configured control_path and ssh_common_args", async () => {
    await expect(
      withDeploy(
        [ED],
        "publickey",
        async () => "used",
        plainConfig,
        "ssh:\n___\nssh_args(env) = -C -o ControlMaster=auto -o ControlPersist=60s -o ServerAliveInterval=30\ncontrol_path(env) = /tmp/x-%C\nssh_common_args(env) = -o ProxyJump=other",
      ),
    ).resolves.toBe("used")
  })

  // Intent: HOO-22's finding - the check reads what Ansible really resolves, so an
  // environment setting that would switch IdentitiesOnly off before the deploy's own
  // options is caught with the machine's own ansible-config.
  const hasAnsibleConfig =
    spawnSync("ansible-config", ["--version"]).status === 0
  ;(hasAnsibleConfig ? test : test.skip)(
    "refuses an ANSIBLE_SSH_ARGS that switches IdentitiesOnly off, as the real ansible-config reports it",
    async () => {
      const before = process.env.ANSIBLE_SSH_ARGS
      process.env.ANSIBLE_SSH_ARGS = "-C -o IdentitiesOnly=no"
      try {
        await withUserSsh(plainConfig, async (sshCommand) => {
          await expect(
            withSshPublicKeyIdentities([ED], "publickey", async () => "used", {
              destination: "root@target",
              sshCommand,
            }),
          ).rejects.toThrow(/sets ssh_args/)
        })
      } finally {
        if (before === undefined) delete process.env.ANSIBLE_SSH_ARGS
        else process.env.ANSIBLE_SSH_ARGS = before
      }
    },
  )

  test("stops when ansible's settings cannot be read", async () => {
    let error: unknown
    await withAnsibleConfig({ exitCode: 1 }, async () => {
      await withUserSsh(plainConfig, async (sshCommand) => {
        error = await withSshPublicKeyIdentities(
          [ED],
          "publickey",
          async () => "used",
          {
            destination: "root@target",
            sshCommand,
          },
        ).catch((e) => e)
      })
    })
    expect(String(error)).toMatch(
      /Could not read Ansible's connection settings/,
    )
  })

  test("gives the deploy its own socket path and a probe none", async () => {
    let probeArgs = ""
    const deployArgs = await withDeploy(
      [ED, RSA],
      "publickey",
      async (all, select) => {
        expect(all).toMatch(/-o ControlPath=\/tmp\/ssh-cp-\w+\/%C/)
        const identity = await select(async (args) => {
          probeArgs = args
          return true
        })
        return identity.sshCommonArgs
      },
    )
    expect(probeArgs).not.toContain("ControlPath")
    expect(deployArgs).toMatch(/-o ControlPath=\/tmp\/ssh-cp-\w+\/%C$/)
  })

  test("the deploy's socket directory is private and removed after", async () => {
    let directory = ""
    await withDeploy([ED], "publickey", async (all) => {
      directory = /ControlPath=(\S+)\/%C/.exec(all)?.[1] ?? ""
      expect(statSync(directory).mode & 0o777).toBe(0o700)
    })
    expect(directory).toMatch(/^\/tmp\/ssh-cp-/)
    expect(existsSync(directory)).toBe(false)
  })

  test("offers one public identity file per key, pinned, and removes them after", async () => {
    let paths: string[] = []
    const args = await withDeploy(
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

  // Intent: the captain's choice on HOO-5, "Keep your SSH setup and have deploys
  // ignore other keys": the user's route and agent stay, their own identities for the
  // target do not, and the jump host keeps the login it is configured with. The real
  // ssh client reads the user's configuration and the deploy's.
  describe("the user's ssh configuration", () => {
    const userConfig = [
      "Host target",
      "  HostName 127.0.0.1",
      "  Port 1",
      "  ProxyJump jumpalias",
      '  IdentityAgent "/run/my agent.sock"',
      "  IdentityFile /home/u/.ssh/same-key-other-name",
      "  CertificateFile /home/u/.ssh/id-cert.pub",
      "  PasswordAuthentication no",
      "  ControlMaster auto",
      "  ControlPath /tmp/shared-%C",
      "Host jumpalias",
      "  HostName 127.0.0.1",
      "  Port 2",
      "  User hop",
      "  IdentityFile none",
      "  KnownHostsCommand /usr/local/bin/jump-hostkeys %H",
      "",
    ].join("\n")

    const resolve = async (
      sshCommand: string,
      args: string,
      host: string,
    ): Promise<Map<string, string[]>> => {
      const out = await ssh(sshCommand, [...args.split(/\s+/), "-G", host])
      expect(out.ok).toBe(true)
      const map = new Map<string, string[]>()
      for (const line of out.stdout.split("\n")) {
        const space = line.indexOf(" ")
        if (space > 0) {
          const name = line.slice(0, space)
          map.set(name, [...(map.get(name) ?? []), line.slice(space + 1)])
        }
      }
      return map
    }

    test("keeps the route and agent, offers only the selected key for the target, and leaves the jump host's login alone", async () => {
      await withAnsibleConfig("ssh:\n___\n", async () => {
        await withUserSsh(userConfig, async (sshCommand) => {
          await withSshPublicKeyIdentities(
            [ED, RSA],
            "publickey",
            async (_all, select) => {
              const identity = await select(async () => true)
              const target = await resolve(
                sshCommand,
                identity.sshCommonArgs,
                "root@target",
              )
              expect(target.get("identityfile")).toEqual([
                expect.stringMatching(/operator-1\.pub$/),
              ])
              expect(target.has("certificatefile")).toBe(false)
              expect(target.get("identitiesonly")).toEqual(["yes"])
              expect(target.get("proxyjump")).toEqual(["jumpalias"])
              expect(target.get("identityagent")).toEqual([
                "/run/my agent.sock",
              ])
              expect(target.get("controlpath")?.[0]).toMatch(
                /^\/tmp\/ssh-cp-\w+\//,
              )
              // The jump host's ssh gets the configuration file, not the target's options.
              const jump = await resolve(
                sshCommand,
                `-F ${/-F (\S+)/.exec(identity.sshCommonArgs)?.[1]}`,
                "jumpalias",
              )
              expect(jump.get("identityfile")).toEqual(["none"])
              expect(jump.get("knownhostscommand")).toEqual([
                "/usr/local/bin/jump-hostkeys %H",
              ])
              expect(target.get("passwordauthentication")).toEqual(["no"])
              expect(jump.get("user")).toEqual(["hop"])
              expect(jump.get("port")).toEqual(["2"])
            },
            { destination: "root@target", sshCommand },
          )
        })
      })
    })

    // The probe's own look must pass on the deploy's configuration for the user's
    // configuration that used to be refused.
    test("probes a host whose configuration names an identity file or certificate of its own", async () => {
      await withAnsibleConfig("ssh:\n___\n", async () => {
        await withUserSsh(userConfig, async (sshCommand) => {
          await withSshPublicKeyIdentities(
            [ED],
            "publickey",
            async (_all, select) => {
              const identity = await select((args) =>
                probeSshLogin("root@target", args, {
                  sshCommand,
                  connectTimeoutSeconds: 2,
                }),
              )
              expect(identity.found).toBe(false)
            },
            { destination: "root@target", sshCommand },
          )
        })
      })
    })
  })

  // Intent: the captain's choice on HOO-5, "Try keys in separate connections before
  // deploying": a long list must not use up MaxAuthTries on one connection.
  describe("select", () => {
    const keys = [`${ED} first`, RSA, ECDSA]

    test("tries each key on its own connection, in order, and offers only the first that logs in", async () => {
      const tried: string[][] = []
      const identity = await withDeploy(
        keys,
        "publickey,password",
        (_all, select) =>
          select(async (args) => {
            const files = [...args.matchAll(/IdentityFile=(\S+)/g)].map(
              (m) => m[1],
            )
            tried.push(files.map((f) => readFileSync(f, "utf8").trim()))
            return tried.length === 2
          }),
      )
      expect(tried).toEqual([[keys[0]], [keys[1]]])
      expect(identity.found).toBe(true)
      expect(identity.sshCommonArgs).toContain(
        "PreferredAuthentications=publickey,password",
      )
      expect(identity.sshCommonArgs.match(/IdentityFile=/g)).toHaveLength(1)
    })

    test("offers the first key alone, keeping the password fallback, when no key logs in", async () => {
      const identity = await withDeploy(
        keys,
        "publickey,password",
        (_all, select) => select(async () => false),
      )
      expect(identity.found).toBe(false)
      expect(identity.sshCommonArgs.match(/IdentityFile=/g)).toHaveLength(1)
      expect(identity.sshCommonArgs).toContain("operator-1.pub")
      expect(identity.sshCommonArgs).toContain("password")
    })

    test("a one-key list is probed once and offered unchanged", async () => {
      let probes = 0
      const all = await withDeploy(
        [ED],
        "publickey",
        async (everyKey, select) => {
          const identity = await select(async () => {
            probes++
            return true
          })
          return { everyKey, selected: identity.sshCommonArgs }
        },
      )
      expect(probes).toBe(1)
      expect(all.selected).toBe(all.everyKey)
    })
  })
})

describe("probeSshLogin", () => {
  // A stand-in ssh records its arguments and answers with the exit code the test
  // sets, so the probe's options are read from a real process.
  const withStandInSsh = async (
    exitCode: number,
    run: (ssh: string, recorded: () => string[]) => Promise<void>,
    resolved = "printf 'identitiesonly yes\\n'",
  ): Promise<void> => {
    const directory = mkdtempSync(join(tmpdir(), "stand-in-ssh-"))
    const log = join(directory, "args.txt")
    const ssh = join(directory, "ssh")
    writeFileSync(
      ssh,
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-G" ]; then ${resolved}; exit 0; fi; done\nprintf '%s\\n' "$@" > ${log}\nexit ${exitCode}\n`,
      { mode: 0o755 },
    )
    try {
      await run(ssh, () => readFileSync(log, "utf8").trim().split("\n"))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  test("is true when one fresh non-interactive connection logs in", async () => {
    await withStandInSsh(0, async (ssh, recorded) => {
      await expect(
        probeSshLogin("root@10.0.0.1", "-o IdentitiesOnly=yes", {
          sshCommand: ssh,
        }),
      ).resolves.toBe(true)
      expect(recorded()).toEqual([
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
        "root@10.0.0.1",
        "exit",
      ])
    })
  })

  // Intent: the captain's choice on HOO-5 - the selected key alone, on a fresh
  // connection. A lookup that does not show that must stop the probe, never pass.
  test("throws when ssh does not resolve the selected identity file", async () => {
    await withStandInSsh(
      0,
      async (ssh) => {
        await expect(
          probeSshLogin(
            "root@10.0.0.1",
            "-o IdentitiesOnly=yes -o IdentityFile=/keys/operator-1.pub",
            { sshCommand: ssh },
          ),
        ).rejects.toThrow(/does not resolve the selected key alone/)
      },
      "printf 'identitiesonly yes\\n'",
    )
  })

  test("throws when ssh resolves the key without IdentitiesOnly", async () => {
    await withStandInSsh(
      0,
      async (ssh) => {
        await expect(
          probeSshLogin(
            "root@10.0.0.1",
            "-o IdentityFile=/keys/operator-1.pub",
            { sshCommand: ssh },
          ),
        ).rejects.toThrow(/IdentitiesOnly on/)
      },
      "printf 'identityfile /keys/operator-1.pub\\nidentitiesonly no\\n'",
    )
  })

  test("leaves the deploy's own ControlPath out of the probe", async () => {
    await withStandInSsh(0, async (ssh, recorded) => {
      await probeSshLogin(
        "root@10.0.0.1",
        "-o IdentitiesOnly=yes -o ControlPath=/tmp/ssh-cp-x/%C",
        { sshCommand: ssh },
      )
      expect(recorded().filter((a) => a.startsWith("ControlPath="))).toEqual([
        "ControlPath=none",
      ])
    })
  })

  test("throws when the configuration adds a certificate file", async () => {
    await withStandInSsh(
      0,
      async (ssh) => {
        await expect(
          probeSshLogin(
            "root@10.0.0.1",
            "-o IdentitiesOnly=yes -o IdentityFile=/keys/operator-1.pub",
            { sshCommand: ssh },
          ),
        ).rejects.toThrow(/offer 1 certificate file/)
      },
      "printf 'identityfile /keys/operator-1.pub\\nidentitiesonly yes\\ncertificatefile /home/u/.ssh/id-cert.pub\\n'",
    )
  })

  test("is false when ssh is rejected", async () => {
    await withStandInSsh(255, async (ssh) => {
      await expect(
        probeSshLogin("root@10.0.0.1", "", { sshCommand: ssh }),
      ).resolves.toBe(false)
    })
  })
})
