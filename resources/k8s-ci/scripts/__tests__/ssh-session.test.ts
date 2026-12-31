import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { withSshSession } from "../ssh-session"

// The connection is private to one run, its control path fits macOS's 104 character
// socket limit, and the run's directory is removed when the run ends. The host key
// check and known_hosts file are those set in src/ssh.yml.

// A socket's name is ssh's hash of the connection: 40 hex characters.
const sshHash = "0123456789abcdef0123456789abcdef01234567"
const macOsSocketLimit = 104

// Ansible renders ssh.yml itself, so its filters and quoting are the ones a run gets. The
// rendered arguments are then split the way Ansible splits them.
const expandedSshOptions = (controlPath: string): string[] => {
  const sshYml = path.join(__dirname, "..", "..", "src", "ssh.yml")
  const renderedVar = (name: string): string => {
    // Ad hoc output is "localhost | SUCCESS => {JSON}".
    const out = execFileSync(
      "ansible",
      [
        "localhost",
        "--inventory",
        "localhost,",
        "--connection",
        "local",
        "--module-name",
        "ansible.builtin.debug",
        "--args",
        `var=${name}`,
        "--extra-vars",
        `@${sshYml}`,
        // Last, so these override ssh.yml's own known_hosts_file.
        "--extra-vars",
        JSON.stringify({
          ssh_control_path: controlPath,
          known_hosts_file: "/home/tester/.ssh/known_hosts",
        }),
      ],
      { encoding: "utf8" },
    )
    return (
      JSON.parse(out.slice(out.indexOf("=> ") + 3)) as Record<string, string>
    )[name]
  }
  // Ansible splits these at blanks: a quoted part is one word without its quotes, and any other quote stays.
  const words = `${renderedVar("ansible_ssh_args")} ${renderedVar("ansible_ssh_common_args")}`
  return [...words.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(
    (m) => m[1] ?? m[2] ?? m[3],
  )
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

  needsAnsible(test, "ansible")(
    "ssh reads the run's options with the host key check and known_hosts file unchanged",
    async () => {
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
        expect(printed).toMatch(/^globalknownhostsfile \/dev\/null$/m)
        expect(printed).toMatch(/^verifyhostkeydns false$/m)
        expect(printed).toMatch(/^updatehostkeys false$/m)
        expect(printed).toMatch(/^controlmaster auto$/m)
        expect(printed).toMatch(/^controlpersist 60$/m)
        expect(printed).toContain(
          `controlpath ${path.dirname(ssh.ssh_control_path)}/`,
        )
      })
    },
  )
})
