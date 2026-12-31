import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const suite = needsAnsible(describe)

const ansible = (file: string, args: string[] = [], extra = {}) =>
  spawnSync(
    "ansible-playbook",
    [
      "-c",
      "local",
      "-i",
      "localhost,",
      "-e",
      JSON.stringify(extra),
      ...args,
      path.join(deployment, file),
    ],
    { encoding: "utf8", env: { ...process.env, ANSIBLE_NOCOLOR: "1" } },
  )

const tasks = (file: string, extra = {}) => {
  const result = ansible(file, ["--list-tasks"], extra)
  expect(result.stderr).not.toMatch(/\[ERROR\]/)
  expect(result.status).toBe(0)
  return result.stdout.split(/\r?\n/).flatMap((line) => {
    const task = line.trim().match(/^(?!play #)(.+?)\s+TAGS:/)
    return task ? [task[1]] : []
  })
}

jest.setTimeout(60_000)
suite("the Mac mini deploy-part target", () => {
  // HOO-1069: one named part, with no update, reboot or unrelated setup.
  it("lists only the four CLI tasks and uses the same tasks in the full deploy", () => {
    const opTasks = [
      "Ask the 1Password CLI for its version as the admin user",
      "Install only the 1Password CLI cask",
      "Ask the 1Password CLI for its version as the admin user",
      "Report the 1Password CLI version",
    ]
    expect(tasks("part.yml", { mac_mini_part: "op" })).toEqual(opTasks)
    const full = tasks("deploy.yml")
    const start = full.indexOf(opTasks[0])
    expect(full.slice(start, start + opTasks.length)).toEqual(opTasks)
  })

  // HOO-1160: the crew's build tools can be deployed while other work runs on the Mac, so the part holds no
  // update, restart, account or privilege step. Its Docker step can stop, so in the full deploy only the part
  // for Unreal Engine comes after it.
  it("lists only the crew tool tasks and runs the same tasks in the full deploy", () => {
    const toolTasks = [
      "Run each crew tool's check as the admin user",
      "Install the crew tools that are missing",
      "Make the folder of the admin's start-up items",
      "Install Docker Desktop's start-up item",
      "Look for the admin's signed-in session",
      "Require the admin signed in at the Mac",
      "Ask launchd whether Docker Desktop's start-up item is turned off",
      "Require Docker Desktop's start-up item not turned off",
      "Compare the loaded start-up item with the intended one",
      "Load Docker Desktop's start-up item",
      "Ask Docker Desktop's engine for an answer",
      "Start Docker Desktop",
      "Wait for Docker Desktop's engine",
      "Run each crew tool's check as the admin user",
      "Report each crew tool",
    ]
    expect(tasks("part.yml", { mac_mini_part: "crew-tools" })).toEqual(
      toolTasks,
    )
    const full = tasks("deploy.yml")
    const start = full.indexOf(toolTasks[0])
    expect(full.slice(start, start + toolTasks.length)).toEqual(toolTasks)
  })

  // HOO-1600: the part installs what Unreal Engine needs and holds no update, restart or account step. It ends the
  // full deploy, because it stops while the Mac has neither Xcode nor its archive.
  it("lists only the Unreal Engine tasks and ends the full deploy with the same tasks", () => {
    const unrealTasks = [
      "Read which Xcode is there",
      "Look for the Epic Games Launcher",
      "Look for the Python environment",
      "Look for this version of Xcode",
      "Require the Xcode archive outside the folders this deploy removes",
      "Install the Epic Games Launcher",
      "Make the Python environment",
      "Install Pillow and NumPy",
      "Look for the command line tools",
      "Require the command line tools",
      "Look for the Xcode archive",
      "Require the Xcode archive on the Mac",
      "Read who signed the Xcode archive",
      "Require Apple's own signature on the Xcode archive",
      "Make a folder to expand Xcode in",
      "Expand the Xcode archive",
      "Read the version in the Xcode archive",
      "Require the planned version in the Xcode archive",
      "Put Xcode in the Applications folder",
      "Look for a finished setup of Xcode",
      "Accept Xcode's license",
      "Do Xcode's first launch",
      "Select Xcode",
      "Remove the Xcode that was replaced",
      "Look for a Metal compiler that works",
      "Download the Metal toolchain",
      "Require the Metal toolchain downloaded in time",
      "Check each tool Unreal Engine needs",
      "Report each tool Unreal Engine needs",
    ]
    expect(tasks("part.yml", { mac_mini_part: "unreal-tools" })).toEqual(
      unrealTasks,
    )
    expect(tasks("deploy.yml").slice(-unrealTasks.length)).toEqual(unrealTasks)
  })

  it("rejects unregistered tasks and every parent-relative task name", () => {
    const machineTasks = readdirSync(path.join(deployment, "tasks"))
      .filter((file) => file.endsWith(".yml"))
      .map((file) => path.basename(file, ".yml"))
    // Written out, so that a new wrapper in tasks/parts cannot excuse itself.
    const exposed = [
      "crew-signing",
      "crew-tools",
      "repository",
      "verify-repository",
    ]
    expect(machineTasks).toContain("macos-update")
    for (const name of machineTasks) {
      for (const part of exposed.includes(name)
        ? [`../${name}`]
        : [name, `../${name}`]) {
        const result = ansible("part.yml", ["--list-tasks"], {
          mac_mini_part: part,
        })
        expect({ part, accepted: result.status === 0 }).toEqual({
          part,
          accepted: false,
        })
        expect(result.stdout).not.toContain("TAGS:")
      }
    }
  })

  // The CLI rollout requires a working existing CLI or exactly one install, then no changes.
  it.each(["missing", "blank", "working"])(
    "converges from a %s op command",
    (initial) => {
      const dir = mkdtempSync(path.join(tmpdir(), "mac-mini-deploy-part-"))
      try {
        const op = path.join(dir, "op")
        const brew = path.join(dir, "brew")
        const calls = path.join(dir, "calls")
        const working = '#!/bin/sh\n[ "$1" = --version ] && echo 2.44.0\n'
        if (initial !== "missing")
          writeFileSync(
            op,
            initial === "blank" ? '#!/bin/sh\nprintf " \\n"\n' : working,
            { mode: 0o755 },
          )
        writeFileSync(calls, "")
        writeFileSync(
          brew,
          `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
[ "$HOMEBREW_NO_AUTO_UPDATE$HOMEBREW_NO_INSTALL_CLEANUP" = 11 ] || exit 2
cat > '${op}' <<'OP'
${working}OP
chmod 755 '${op}'
`,
          { mode: 0o755 },
        )
        const values = {
          mac_mini_part: "op",
          devtools_homebrew: brew,
          op_login_shell: "/bin/bash",
          op_version_shell: `'${op}' --version`,
          ansible_remote_tmp: path.join(dir, "remote"),
        }
        for (const run of [1, 2]) {
          const result = ansible("part.yml", [], values)
          expect(`${result.stdout}${result.stderr}`).toContain(
            "PASS - 1Password CLI (op) 2.44.0",
          )
          expect(result.status).toBe(0)
          if (run === 2 || initial === "working")
            expect(result.stdout).toMatch(/changed=0\b/)
          expect(readFileSync(calls, "utf8")).toBe(
            initial === "working" ? "" : "install --cask 1password-cli\n",
          )
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
