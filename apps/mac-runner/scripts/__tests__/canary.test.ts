import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  readSightings,
  walkFunction,
  writeNeedle,
} from "../../test-support/canary-walk"
import { sshdAvailable, withSshLab } from "../../test-support/ssh-lab"

const root = path.resolve(__dirname, "..", "..", "..", "..")
const entry = path.join(root, "apps", "mac-runner", "scripts", "deploy.sh")

// The play reads its secrets from a pipe only on macOS, and ps shows another process's environment
// only there.
const available =
  process.platform === "darwin" &&
  sshdAvailable &&
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

/**
 * The Mac's sudo, as a disposable target. It answers Ansible as `sudo -S -p` does, with the
 * terminal's echo off while it reads the password, and refuses the password as a wrong one, so
 * nothing runs as root. It writes to `<dir>/sudo-seen` only whether its arguments or environment
 * hold the canary in `<dir>/needle` and whether the password was the canary.
 */
const standInSudo = (dir: string): string =>
  [
    "#!/bin/sh",
    `needle='${dir}/needle'`,
    `if printf '%s\\n' "$@" | /usr/bin/grep -qF -f "$needle"; then args=yes; else args=no; fi`,
    `if /usr/bin/env | /usr/bin/grep -qF -f "$needle"; then env=yes; else env=no; fi`,
    "prompt=",
    "while [ $# -gt 0 ]; do case $1 in -p) prompt=$2; shift 2 ;; -u) shift 2 ;; -*) shift ;; *) break ;; esac; done",
    `printf '%s' "$prompt" >&2`,
    "/bin/stty -echo 2>/dev/null",
    "IFS= read -r password",
    "/bin/stty echo 2>/dev/null",
    'if [ "$password" = "$(/bin/cat "$needle")" ]; then got=canary; else got=other; fi',
    `echo "args=$args env=$env password=$got" >> '${dir}/sudo-seen'`,
    "echo 'Sorry, try again.' >&2",
    "exit 1",
    "",
  ].join("\n")

jest.setTimeout(180_000)

// Intent: the captain's choice on the review of the Mac mini deploy's canary, "No, start with a
// disposable sudo target (no live change)": a canary deploy, a fake password started the way the
// app's Secrets starts the real one, hands it to the Mac's sudo as its password and to no
// program's arguments, environment or output on the way, and stops before it changes anything.
;(available ? test : test.skip)(
  "the canary deploy hands the password to the Mac's sudo alone, and stops there",
  () =>
    withSshLab(
      "mac-runner-canary-",
      async ({
        dir,
        me,
        bin,
        port,
        keygen,
        startDaemon,
        configure,
        records,
      }) => {
        keygen("host")
        await startDaemon("host")
        const canary = `canary-${randomBytes(8).toString("hex")}`
        writeNeedle(dir, canary)
        // The deploy names a documentation address; this route takes every connection to the lab's
        // sshd, so nothing leaves this computer. Every ssh the deploy and Ansible start walks its
        // ancestors first.
        configure(
          [`ProxyCommand /usr/bin/nc 127.0.0.1 ${port}`],
          `${walkFunction(dir, process.pid)}\nwalk "$@"`,
        )
        const sudo = path.join(dir, "sudo")
        writeFileSync(sudo, standInSudo(dir), { mode: 0o755 })
        writeFileSync(
          path.join(bin, "op"),
          `#!/bin/sh\ntouch '${dir}/op-ran'\nexit 1\n`,
          { mode: 0o755 },
        )
        // Jest runs under Nx here, and the agent socket would reach the operator's own keys.
        const { NX_TASK_TARGET_PROJECT, SSH_AUTH_SOCK, ...ambient } =
          process.env
        const run = spawnSync(
          entry,
          [
            "--host=192.0.2.10",
            `--user=${me}`,
            `--sshPublicKeysFile=${path.join(dir, "operator.pub")}`,
          ],
          {
            cwd: root,
            encoding: "utf8",
            env: {
              ...ambient,
              // The Mac's known hosts file is looked for here, never in the operator's own.
              HOME: dir,
              MAC_RUNNER_PASSWORD: canary,
              ANSIBLE_BECOME_EXE: sudo,
            },
            timeout: 150_000,
          },
        )
        const output = `${run.stdout}${run.stderr}`

        expect(run.error).toBeUndefined()
        expect(run.status).toBe(1)
        expect(output).toContain("Incorrect sudo password")
        expect(output).not.toContain(canary)
        // The play's first task asked sudo once, and the canary was its password and nothing else.
        expect(records(path.join(dir, "sudo-seen"))).toEqual([
          "args=no env=no password=canary",
        ])
        expect(existsSync(path.join(dir, "op-ran"))).toBe(false)
        const sightings = readSightings(dir)
        // The walk read ansible-playbook itself, which holds the canary to hand to sudo.
        expect(
          sightings.some(
            (sighting) => sighting.isPlaybook && sighting.held === "no",
          ),
        ).toBe(true)
        expect(
          sightings.find((sighting) => sighting.pid === run.pid),
        ).toMatchObject({ held: "no" })
        expect(sightings.filter((sighting) => sighting.held !== "no")).toEqual(
          [],
        )
      },
    ),
)
