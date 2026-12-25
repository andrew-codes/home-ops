import { describe, expect, test } from "@jest/globals"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { withSshSession } from "../ssh-session"

// The connection is private to one run, its control path fits macOS's 104 character
// socket limit, and the run's directory is removed when the run ends. The host key
// check and known_hosts file are those set in src/ssh.yml.

// A socket's name is ssh's hash of the connection: 40 hex characters.
const sshHash = "0123456789abcdef0123456789abcdef01234567"
const macOsSocketLimit = 104

const sshSettings = (): Record<string, string> => {
  const file = parse(
    fs.readFileSync(path.join(__dirname, "..", "..", "src", "ssh.yml"), "utf8"),
  ) as Record<string, string>
  return file
}

const expandedSshOptions = (controlPath: string): string[] => {
  const settings = sshSettings()
  const values: Record<string, string> = {
    ssh_control_path: controlPath,
    known_hosts_file: "/home/tester/.ssh/known_hosts",
  }
  const expand = (text: string): string =>
    text.replace(
      /\{\{\s*(\w+)\s*\}\}/g,
      (_, name: string) => values[name] ?? "",
    )
  const args = [
    settings.ansible_ssh_args,
    settings.ansible_ssh_common_args,
  ].map((value) => expand(value))
  // The YAML quotes stand for a shell's quoting, which execFile does not apply.
  return args.join(" ").replace(/"/g, "").split(/\s+/).filter(Boolean)
}

describe("withSshSession", () => {
  test("keeps the control socket path under the macOS socket limit", async () => {
    const controlPath = await withSshSession(
      async (ssh) => ssh.ssh_control_path,
    )

    const socketPath = controlPath.replace("%C", sshHash)
    expect(socketPath.length).toBeLessThan(macOsSocketLimit)
  })

  test("gives each run its own control directory", async () => {
    const first = await withSshSession(async (ssh) => ssh.ssh_control_path)
    const second = await withSshSession(async (ssh) => ssh.ssh_control_path)

    expect(path.dirname(first)).not.toEqual(path.dirname(second))
  })

  test("removes its control directory when the run succeeds", async () => {
    let seen = ""
    await withSshSession(async (ssh) => {
      seen = path.dirname(ssh.ssh_control_path)
    })

    expect(fs.existsSync(seen)).toBe(false)
  })

  test("removes its control directory when the run fails", async () => {
    let seen = ""
    await expect(
      withSshSession(async (ssh) => {
        seen = path.dirname(ssh.ssh_control_path)
        throw new Error("play failed")
      }),
    ).rejects.toThrow("play failed")

    expect(fs.existsSync(seen)).toBe(false)
  })

  test("ssh reads the run's options with the host key check and known_hosts file unchanged", async () => {
    await withSshSession(async (ssh) => {
      const options = expandedSshOptions(ssh.ssh_control_path)
      const printed = execFileSync("ssh", ["-G", ...options, "ci-control"], {
        encoding: "utf8",
      })

      expect(printed).toMatch(/^stricthostkeychecking true$/m)
      expect(printed).toMatch(
        /^userknownhostsfile \/home\/tester\/\.ssh\/known_hosts$/m,
      )
      expect(printed).toMatch(/^hostkeyalgorithms ssh-ed25519$/m)
      expect(printed).toMatch(/^controlmaster auto$/m)
      expect(printed).toMatch(/^controlpersist 60$/m)
      expect(printed).toContain(
        `controlpath ${path.dirname(ssh.ssh_control_path)}/`,
      )
    })
  })
})
