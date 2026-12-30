import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { compareHostKeys } from "../repository-host-key"

const tasks = path.resolve(__dirname, "../../src/deployment/tasks")
jest.setTimeout(180_000)
const suite = needsAnsible(needsAnsible(describe), "ssh-keygen")

suite("Mac mini repository setup", () => {
  it("creates a pinned, isolated repository connection and detects a changed host pin", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mac-repository-"))
    try {
      const home = path.join(root, "home")
      const bin = path.join(root, "bin")
      mkdirSync(home)
      mkdirSync(bin)
      mkdirSync(path.join(home, ".ssh"))
      writeFileSync(
        path.join(home, ".ssh", "config"),
        `Include "${home}/.ssh/config.local"\nHost *\n  ServerAliveInterval 30\n`,
      )
      writeFileSync(
        path.join(home, ".ssh", "config.local"),
        "ServerAliveInterval 45\nHost another-host\n  User existing\n",
      )
      writeFileSync(
        path.join(home, ".gitconfig"),
        "[user]\n\tname = Repository Test\n",
      )
      const unchanged = [".ssh/config", ".ssh/config.local", ".gitconfig"].map(
        (file) =>
          createHash("sha256")
            .update(readFileSync(path.join(home, file)))
            .digest("hex"),
      )
      const otherSsh = () =>
        spawnSync(
          "ssh",
          ["-G", "-F", path.join(home, ".ssh", "config"), "another-host"],
          { encoding: "utf8" },
        )
      const otherBefore = otherSsh()
      expect(otherBefore.status).toBe(0)
      const key = path.join(root, "host-key")
      const generated = spawnSync(
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-f", key],
        { encoding: "utf8" },
      )
      expect(generated.status).toBe(0)
      const publicKey = readFileSync(`${key}.pub`, "utf8")
        .trim()
        .split(" ")
        .slice(0, 2)
        .join(" ")
      const fingerprint = spawnSync("ssh-keygen", ["-lf", `${key}.pub`], {
        encoding: "utf8",
      }).stdout.split(" ")[1]
      const brew = path.join(bin, "brew")
      writeFileSync(
        brew,
        `#!/bin/sh\ncase "$1" in\n  list) test -f ${JSON.stringify(path.join(root, "installed"))} ;;\n  install) touch ${JSON.stringify(path.join(root, "installed"))} ;;\n  *) exit 1 ;;\nesac\n`,
      )
      chmodSync(brew, 0o755)
      const realLfs = spawnSync("which", ["git-lfs"], { encoding: "utf8" })
      expect(realLfs.status).toBe(0)
      writeFileSync(
        path.join(bin, "git-lfs"),
        `#!/bin/sh\nexec ${JSON.stringify(realLfs.stdout.trim())} "$@"\n`,
        { mode: 0o755 },
      )
      const vars = path.join(root, "vars.json")
      const values = {
        admin_home: home,
        devtools_homebrew: brew,
        repository_windows_host: "192.0.2.20",
        repository_windows_user: "repoaccess",
        repository_path: "git/design-project.git",
        repository_known_host: `windows-dev ${publicKey}`,
        repository_host_fingerprint: fingerprint,
        mac_mini_part: "repository",
      }
      writeFileSync(vars, JSON.stringify(values))
      const play = (name: string) => {
        const filename = path.join(root, `${name}.yml`)
        writeFileSync(
          filename,
          `---\n- hosts: localhost\n  gather_facts: false\n  tasks:\n    - ansible.builtin.import_tasks: ${tasks}/${name}.yml\n`,
        )
        const result = spawnSync(
          "ansible-playbook",
          ["-c", "local", "-i", "localhost,", "-e", `@${vars}`, filename],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: home,
              ANSIBLE_NOCOLOR: "1",
              ANSIBLE_LOCAL_TEMP: path.join(root, "ansible-local"),
              ANSIBLE_REMOTE_TEMP: path.join(root, "ansible-remote"),
            },
          },
        )
        return { status: result.status, output: result.stdout + result.stderr }
      }
      const listed = spawnSync(
        "ansible-playbook",
        [
          "-c",
          "local",
          "-i",
          "localhost,",
          "-e",
          `@${vars}`,
          "--list-tasks",
          path.join(tasks, "..", "part.yml"),
        ],
        { encoding: "utf8" },
      )
      expect(listed.status).toBe(0)
      const names = listed.stdout.split(/\r?\n/).flatMap((line) => {
        const match = line.trim().match(/^(?!play #)(.+?)\s+TAGS:/)
        return match ? [match[1]] : []
      })
      const verificationTasks = [
        "Read repository key and unrelated settings fingerprints",
        "Show repository key and unrelated settings fingerprints",
        "Read the repository private key metadata",
        "Require a private repository key",
        "Check the repository key and host pin on the Mac",
        "Read the effective SSH settings without connecting",
        "Require the restricted connection settings",
        "Check effective Git LFS settings for the repository remote",
        "Require repository LFS filters and pure SSH without connection reuse",
        "Check that Git LFS runs",
        "Require Git LFS",
      ]
      expect(names).toEqual([
        "Check the repository connection inputs",
        "Check the saved host key fingerprint before writing it",
        "Require the expected saved host key",
        "Create the SSH directory",
        "Inspect the repository key files",
        "Refuse an incomplete or unsafe existing key",
        "Generate the Mac mini's repository key",
        "Restrict the repository private key",
        "Read the public half of the repository key",
        "Require an ed25519 repository key",
        "Write the matching public half",
        "Pin the saved windows-dev host key",
        "Put the repository connection first in the local SSH settings",
        "Include local SSH settings only for the repository alias",
        "Create the repository Git settings directory",
        "Check whether Git LFS is installed",
        "Install Git LFS",
        "Create a temporary repository Git configuration",
        "Install Git LFS filters into the temporary configuration",
        "Set repository LFS executable paths",
        "Read the generated repository LFS filters",
        "Install the repository Git configuration",
        "Apply the Git LFS settings only to the repository remote",
        ...verificationTasks,
      ])
      const listedVerify = spawnSync(
        "ansible-playbook",
        [
          "-c",
          "local",
          "-i",
          "localhost,",
          "-e",
          `@${vars}`,
          "-e",
          JSON.stringify({ mac_mini_part: "verify-repository" }),
          "--list-tasks",
          path.join(tasks, "..", "part.yml"),
        ],
        { encoding: "utf8" },
      )
      expect(listedVerify.status).toBe(0)
      const verifyNames = listedVerify.stdout.split(/\r?\n/).flatMap((line) => {
        const match = line.trim().match(/^(?!play #)(.+?)\s+TAGS:/)
        return match ? [match[1]] : []
      })
      expect(verifyNames).toEqual(verificationTasks)
      writeFileSync(
        vars,
        JSON.stringify({
          ...values,
          repository_host_fingerprint: "SHA256:wrong",
        }),
      )
      const refused = play("repository")
      expect(refused.status).not.toBe(0)
      expect(existsSync(path.join(home, ".ssh", "repository_ed25519"))).toBe(
        false,
      )
      expect(
        readFileSync(path.join(home, ".ssh", "config.local"), "utf8"),
      ).toBe("ServerAliveInterval 45\nHost another-host\n  User existing\n")
      writeFileSync(vars, JSON.stringify(values))
      const readings = (output: string) => {
        const names = ["SSH_CONFIG", "SSH_LOCAL", "GIT_CONFIG"]
        return names.map((name) => {
          const match = output.match(
            new RegExp(`${name}_UNMANAGED_SHA256=([0-9a-f]{64})`),
          )
          expect(match).not.toBeNull()
          return match?.[1]
        })
      }
      const before = play("verify-repository")
      expect(before.status).not.toBe(0)
      expect(before.output).toContain("MAC_REPO_KEY=ABSENT")
      expect(readings(before.output)).toEqual(unchanged)
      const setup = play("repository")
      expect(setup.output).toEqual(expect.stringContaining("failed=0"))
      expect(setup.status).toBe(0)
      const otherAfter = otherSsh()
      expect(otherAfter.status).toBe(0)
      expect(otherAfter.stdout).toBe(otherBefore.stdout)
      const firstKey = readFileSync(
        path.join(home, ".ssh", "repository_ed25519"),
      )
      expect(setup.output).not.toContain(firstKey.toString())
      expect(readFileSync(path.join(home, ".ssh", "config"), "utf8")).toContain(
        "ServerAliveInterval 30",
      )
      const otherRepo = path.join(root, "other-repo")
      mkdirSync(otherRepo)
      const gitEnv = {
        ...process.env,
        HOME: home,
        GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
      }
      expect(
        spawnSync("git", ["-C", otherRepo, "init", "-q"], { env: gitEnv })
          .status,
      ).toBe(0)
      expect(
        spawnSync(
          "git",
          ["-C", otherRepo, "config", "--get", "lfs.sshtransfer"],
          { env: gitEnv },
        ).status,
      ).toBe(1)
      let seed = 0x9912026
      for (let index = 0; index < 64; index++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const remote = `windows-dev:git/project-${seed.toString(36)}.git`
        expect(
          spawnSync(
            "git",
            ["-C", otherRepo, "config", "remote.origin.url", remote],
            { env: gitEnv },
          ).status,
        ).toBe(0)
        expect(
          spawnSync(
            "git",
            ["-C", otherRepo, "config", "--get", "filter.lfs.process"],
            { env: gitEnv },
          ).status,
        ).toBe(1)
      }

      const bare = path.join(root, "remote.git")
      const source = path.join(root, "source")
      const clone = path.join(root, "clone")
      mkdirSync(source)
      const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync("git", args, {
          cwd,
          env: gitEnv,
          encoding: "utf8",
        })
        expect({ status: result.status, stderr: result.stderr }).toEqual({
          status: 0,
          stderr: expect.any(String),
        })
      }
      git(root, "init", "--bare", "-q", "-b", "main", bare)
      git(source, "init", "-q", "-b", "main")
      git(source, "lfs", "install", "--local", "--skip-repo")
      git(source, "lfs", "track", "*.bin")
      const asset = readFileSync(process.execPath).subarray(0, 1024 * 1024)
      expect(asset.length).toBe(1024 * 1024)
      writeFileSync(path.join(source, "asset.bin"), asset)
      git(source, "add", ".gitattributes", "asset.bin")
      git(
        source,
        "-c",
        "user.name=Repository Test",
        "-c",
        "user.email=repository@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "store LFS asset",
      )
      git(source, "remote", "add", "origin", bare)
      git(source, "push", "-q", "origin", "main")
      const configuredGit = readFileSync(path.join(home, ".gitconfig"))
      git(
        root,
        "config",
        "--global",
        `url.${pathToFileURL(bare).href}.insteadOf`,
        "windows-dev:git/design-project.git",
      )
      git(root, "clone", "-q", "windows-dev:git/design-project.git", clone)
      writeFileSync(path.join(home, ".gitconfig"), configuredGit)
      expect(
        Buffer.compare(readFileSync(path.join(clone, "asset.bin")), asset),
      ).toBe(0)

      expect(
        readFileSync(path.join(home, ".ssh", "config.local"), "utf8"),
      ).toContain("Host another-host\n  User existing")
      const firstVerify = play("verify-repository")
      expect(firstVerify.output).toEqual(expect.stringContaining("failed=0"))
      expect(firstVerify.status).toBe(0)
      expect(readings(firstVerify.output)).toEqual(unchanged)
      const repositoryFingerprint = spawnSync(
        "ssh-keygen",
        ["-lf", path.join(home, ".ssh", "repository_ed25519.pub")],
        { encoding: "utf8" },
      ).stdout.split(" ")[1]
      expect(firstVerify.output).toContain(
        `MAC_REPO_KEY=${repositoryFingerprint}`,
      )
      // The repository key must stay on the Mac, including when a public-file path is a link.
      for (const name of ["repository_ed25519.pub", "repository_known_hosts"]) {
        const file = path.join(home, ".ssh", name)
        const saved = `${file}.saved`
        renameSync(file, saved)
        symlinkSync(saved, file)
        expect(play("verify-repository").status).not.toBe(0)
        unlinkSync(file)
        renameSync(saved, file)
      }
      const sshConfig = path.join(home, ".ssh", "config")
      const originalConfig = readFileSync(sshConfig, "utf8")
      for (const proxy of [
        "ProxyJump jump.example",
        "ProxyCommand nc jump.example 22",
      ]) {
        writeFileSync(sshConfig, `${originalConfig}\nHost *\n  ${proxy}\n`)
        expect(play("verify-repository").status).not.toBe(0)
      }
      writeFileSync(sshConfig, originalConfig)
      const rerun = play("repository")
      expect(rerun.output).toEqual(expect.stringContaining("changed=0"))
      expect(rerun.status).toBe(0)
      expect(
        readFileSync(path.join(home, ".ssh", "repository_ed25519")),
      ).toEqual(firstKey)
      const secondVerify = play("verify-repository")
      expect(secondVerify.status).toBe(0)
      expect(secondVerify.output).toContain(
        `MAC_REPO_KEY=${repositoryFingerprint}`,
      )
      expect(readings(secondVerify.output)).toEqual(unchanged)
      expect(
        compareHostKeys(
          `192.0.2.20 ${publicKey}`,
          `${publicKey} windows-dev`,
          fingerprint,
        ),
      ).toBe(`windows-dev ${publicKey}`)
      expect(() =>
        compareHostKeys(
          `192.0.2.20 ${publicKey}`,
          `${publicKey} windows-dev`,
          "SHA256:not-the-fingerprint",
        ),
      ).toThrow("approved fingerprint")
      expect(() =>
        compareHostKeys(
          `192.0.2.20 ${publicKey}`,
          "ssh-ed25519 AAAA",
          fingerprint,
        ),
      ).toThrow("do not match")
      const encoded = publicKey.split(" ")[1]
      for (let i = 0; i < 16; i++) {
        const changed =
          encoded.slice(0, i) +
          (encoded[i] === "A" ? "B" : "A") +
          encoded.slice(i + 1)
        expect(() =>
          compareHostKeys(
            `192.0.2.20 ssh-ed25519 ${changed}`,
            publicKey,
            fingerprint,
          ),
        ).toThrow()
        expect(() =>
          compareHostKeys(
            `192.0.2.20 ssh-ed25519 ${changed}`,
            `ssh-ed25519 ${changed}`,
            fingerprint,
          ),
        ).toThrow()
      }
      writeFileSync(
        path.join(home, ".ssh", "repository_known_hosts"),
        "windows-dev ssh-ed25519 invalid\n",
      )
      const broken = play("verify-repository")
      expect(broken.status).not.toBe(0)

      let privacySeed = 0x9912026
      for (let index = 0; index < 8; index++) {
        privacySeed = (Math.imul(privacySeed, 1664525) + 1013904223) >>> 0
        const privatePath = `git/project-${privacySeed.toString(36)}.git`
        writeFileSync(
          vars,
          JSON.stringify({ ...values, repository_path: privatePath }),
        )
        const result = spawnSync(
          "ansible-playbook",
          [
            "-c",
            "local",
            "-i",
            "localhost,",
            "-e",
            `@${vars}`,
            "-v",
            "--diff",
            "--start-at-task",
            "Apply the Git LFS settings only to the repository remote",
            path.join(root, "repository.yml"),
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              HOME: home,
              ANSIBLE_NOCOLOR: "1",
              ANSIBLE_LOCAL_TEMP: path.join(root, "ansible-local"),
              ANSIBLE_REMOTE_TEMP: path.join(root, "ansible-remote"),
            },
          },
        )
        expect(result.status).toBe(0)
        expect(readFileSync(path.join(home, ".gitconfig"), "utf8")).toContain(
          privatePath,
        )
        expect(result.stdout + result.stderr).not.toContain(privatePath)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
