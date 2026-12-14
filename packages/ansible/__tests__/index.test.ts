import { execFileSync } from "node:child_process"
import { describe, expect, test } from "@jest/globals"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dirname } from "node:path"
import { buildPlaybookCommand, writeSecretVarsFile } from "../src/index"

describe("buildPlaybookCommand quoting", () => {
  test("a value with an apostrophe reaches ansible-playbook unchanged", async () => {
    const comment = `andrew: Andrew's laptop "main" $HOME \`x\``
    const command = buildPlaybookCommand("play.yml", ["h"], { key: comment })
    // A stand-in `ansible-playbook` on PATH prints its --extra-vars argument.
    const bin = await mkdtemp(join(tmpdir(), "fake-ansible-"))
    await writeFile(
      join(bin, "ansible-playbook"),
      "#!/bin/sh\nprintf '%s' \"$4\"\n",
      { mode: 0o755 },
    )
    const printed = execFileSync("sh", ["-c", command], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    })
    await rm(bin, { recursive: true, force: true })
    expect(JSON.parse(printed).key).toBe(comment)
  })
})

describe("buildPlaybookCommand", () => {
  test("pins the python interpreter when no vars are given", () => {
    const command = buildPlaybookCommand("play.yml", ["10.0.0.1"])

    expect(command).toContain(
      `--extra-vars '{"ansible_python_interpreter":"/usr/bin/python3"}'`,
    )
    expect(command).toContain(`--inventory "10.0.0.1,"`)
  })

  test("keeps caller vars alongside the pinned interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a", "b"], {
      observability_host: "10.0.0.2",
    })

    expect(command).toContain(`"ansible_python_interpreter":"/usr/bin/python3"`)
    expect(command).toContain(`"observability_host":"10.0.0.2"`)
    expect(command).toContain(`--inventory "a,b,"`)
  })

  test("lets a caller override the interpreter", () => {
    const command = buildPlaybookCommand("play.yml", ["a"], {
      ansible_python_interpreter: "/usr/bin/python3.11",
    })

    expect(command).toContain(
      `"ansible_python_interpreter":"/usr/bin/python3.11"`,
    )
    expect(command).not.toContain(`"/usr/bin/python3"`)
  })

  test("passes the private key when given", () => {
    expect(buildPlaybookCommand("play.yml", ["a"], {}, "/k")).toContain(
      "--private-key /k",
    )
  })
})

describe("secret variables", () => {
  test("loads them from a file, so the values stay off the command line", () => {
    const command = buildPlaybookCommand(
      "play.yml",
      ["a"],
      { ssh_public_key: "ssh-ed25519 AAAA" },
      undefined,
      "/tmp/ansible-secrets-x/secret-vars.json",
    )

    expect(command).toContain(
      `--extra-vars '@/tmp/ansible-secrets-x/secret-vars.json'`,
    )
    expect(command).not.toContain("ansible_password")
  })

  test("adds no secrets argument when there is no secrets file", () => {
    expect(buildPlaybookCommand("play.yml", ["a"])).not.toContain("@")
  })

  test("writes the file readable by its owner only and removes it afterwards", async () => {
    const secret = `pa'ss"word $(touch /tmp/pwned)`
    const { path, cleanup } = await writeSecretVarsFile({
      ansible_password: secret,
    })

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ansible_password: secret,
    })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)

    await cleanup()
    await expect(stat(dirname(path))).rejects.toThrow()
  })
})
