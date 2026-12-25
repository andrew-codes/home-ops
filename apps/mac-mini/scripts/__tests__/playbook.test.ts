import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  readSightings,
  walkFunction,
  writeNeedle,
} from "../../test-support/canary-walk"
import { runPlaybook } from "../playbook"

const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0
const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex")

// Intent: the captain's choice on the review of the Mac mini deploy, "Pass the password directly
// for this deploy and test the entry point": the play receives the admin password and the operator
// keys exactly as given, a template marker included, while no process from ansible-playbook down to
// a task's command holds the password in its arguments or environment. runPlaybook reads the
// secrets from a pipe only on macOS, so the test runs only there and with ansible-playbook installed.
;(hasAnsible && process.platform === "darwin" ? test : test.skip)(
  "the play receives the secrets whole, and no process it runs holds the password",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mac-mini-playbook-"))
    const saved = {
      local: process.env.ANSIBLE_LOCAL_TEMP,
      color: process.env.ANSIBLE_NOCOLOR,
    }
    try {
      const marker = `canary-${randomBytes(8).toString("hex")}`
      // Each character YAML or Jinja would change if the value were not handed over as data.
      const password = `${marker} {{ 7 * 6 }} {% if x %} "q" 'a' \\ \u00e9\ttab\nline \u2028 \u{1F600} \${HOME} %{x}`
      const keys = [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop {{ lookup('env', 'HOME') }}",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHjzZ3Wb4v0fK3H5C8CwFz3oH1X2k8GgQyC0C8FJ8G9L phone",
      ]
      writeNeedle(dir, marker)
      const walker = path.join(dir, "walk.sh")
      writeFileSync(walker, `${walkFunction(dir, process.pid)}\nwalk\n`)
      const play = path.join(dir, "play.yml")
      writeFileSync(
        play,
        [
          "- hosts: all",
          "  gather_facts: false",
          "  tasks:",
          "    - ansible.builtin.copy:",
          '        dest: "{{ out }}/hashes"',
          "        content: \"{{ ([admin_password, ansible_become_password] + admin_ssh_public_keys) | map('hash', 'sha256') | join('\\n') }}\"",
          "      no_log: true",
          "    - ansible.builtin.command: /bin/sh {{ walker }}",
          "",
        ].join("\n"),
      )
      process.env.ANSIBLE_LOCAL_TEMP = path.join(dir, "local-tmp")
      process.env.ANSIBLE_NOCOLOR = "1"

      await runPlaybook(
        play,
        "localhost",
        {
          ansible_connection: "local",
          ansible_python_interpreter: "auto_silent",
          ansible_remote_tmp: path.join(dir, "remote-tmp"),
          out: dir,
          walker,
        },
        {
          admin_password: password,
          ansible_become_password: password,
          admin_ssh_public_keys: keys,
        },
      )

      expect(
        readFileSync(path.join(dir, "hashes"), "utf8").split("\n"),
      ).toEqual([password, password, ...keys].map(sha256))
      const sightings = readSightings(dir)
      // The task's command, the module's Python, Ansible's worker and ansible-playbook itself are read.
      expect(
        sightings.filter((sighting) => sighting.held === "no").length,
      ).toBeGreaterThanOrEqual(4)
      expect(
        sightings.some(
          (sighting) => sighting.isPlaybook && sighting.held === "no",
        ),
      ).toBe(true)
      expect(sightings.filter((sighting) => sighting.held === "yes")).toEqual(
        [],
      )
    } finally {
      process.env.ANSIBLE_LOCAL_TEMP = saved.local
      process.env.ANSIBLE_NOCOLOR = saved.color
      if (saved.local === undefined) delete process.env.ANSIBLE_LOCAL_TEMP
      if (saved.color === undefined) delete process.env.ANSIBLE_NOCOLOR
      rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)

// Intent: the walk above sees a canary in its own environment and in an ancestor's, so its "no"
// answers are readings, not a walk that never looks.
;(process.platform === "darwin" ? test : test.skip)(
  "the walk sees a canary where a process holds it",
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mac-mini-walk-"))
    try {
      const marker = `canary-${randomBytes(8).toString("hex")}`
      writeNeedle(dir, marker)
      const script = `${walkFunction(dir, process.pid)}\nwalk`
      spawnSync("/bin/sh", ["-c", script], {
        env: { ...process.env, PROBE: marker },
      })
      expect(readSightings(dir).map((sighting) => sighting.held)).toEqual([
        "yes",
      ])

      rmSync(path.join(dir, "seen"))
      // Node holds the canary and starts the walk without it.
      spawnSync(
        process.execPath,
        [
          "-e",
          'require("node:child_process").spawnSync("/bin/sh", ["-c", process.argv[1]], { env: { PATH: process.env.PATH } })',
          script,
        ],
        { env: { ...process.env, PROBE: marker } },
      )
      expect(readSightings(dir).map((sighting) => sighting.held)).toEqual([
        "no",
        "yes",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
