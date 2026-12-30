import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import path from "node:path"
import fs from "node:fs"
import { cleanUp } from "../../test-support/proxmox"
import {
  hasPwsh,
  runFunctions,
  runOnWindows,
  windowsGuest,
} from "../../test-support/windows"

const deployPlay = path.join(__dirname, "..", "deploy.yml")
const shutdownPlay = path.join(__dirname, "..", "shutdown.yml")

/** The two guest plays as scripts/snapshot.ts runs them: shutdown.yml only after deploy.yml. */
const setUp = (
  guest: ReturnType<typeof windowsGuest>,
  vars?: Record<string, unknown>,
) => {
  const deployed = runOnWindows(deployPlay, guest, vars)
  if (deployed.status !== 0) return deployed
  const shutDown = runOnWindows(shutdownPlay, guest, vars)
  return { status: shutDown.status, output: deployed.output + shutDown.output }
}

afterAll(cleanUp)

// The guest steps run in PowerShell 7 here; a computer without it skips them.
const describeWithPwsh = hasPwsh ? describe : describe.skip
const describePlay = hasPwsh ? needsAnsible(describe) : describe.skip

const shutdowns = (calls: string[]) =>
  calls.filter((call) => call.startsWith("shutdown "))

describePlay("deploy.yml", () => {
  test("sets up a limited user and the runner, turns updates off and shuts down", () => {
    const guest = windowsGuest({
      groups: { Users: [], Administrators: ["ciadmin", "c4-runner"] },
    })

    const { status, output } = setUp(guest)

    expect(output).toContain("failed=0")
    expect(status).toBe(0)
    const state = guest.state()
    expect(state.users).toContain("c4-runner")
    expect(state.groups).toEqual({
      Users: ["c4-runner"],
      Administrators: ["ciadmin"],
    })
    expect(fs.existsSync(path.join(guest.runnerRoot, "run.cmd"))).toBe(true)
    expect(guest.calls()).toContain("registry NoAutoUpdate=1")
    // The reset service starts each job's runner from a scheduled task.
    expect(guest.calls()).toContain(
      "win_user_right SeBatchLogonRight add c4-runner",
    )
    // The install's copy of the administrator password is gone.
    expect(fs.existsSync(guest.unattend)).toBe(false)
    expect(JSON.stringify(state.registry)).not.toContain("left by the install")
    expect(shutdowns(guest.calls())).toEqual(["shutdown /s /t 15"])
  }, 120_000)

  // Intent: "put the Windows CI key in before its clean snapshot".
  test("lets firstmate's key sign in beside the keys already there, before shutting down", () => {
    const guest = windowsGuest({
      groups: { Users: [], Administrators: ["ciadmin", "c4-runner"] },
    })
    // As Windows' OpenSSH installs it, with the key the install gave the VM.
    const ssh = path.join(guest.root, "ProgramData/ssh")
    fs.mkdirSync(ssh, { recursive: true })
    fs.writeFileSync(
      path.join(ssh, "sshd_config"),
      "Match Group administrators\n  AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys\n",
    )
    const file = path.join(ssh, "administrators_authorized_keys")
    // Disposable keys made with ssh-keygen; the private halves were discarded.
    const operator =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl operator"
    const line =
      'restrict,from="10.2.0.70" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGrA+WZ67ijH3zGgJZTlZuezOqGvT6qn4plZP0pbY+Fb home-ops-firstmate:windows-ci'
    fs.writeFileSync(file, `${operator}\r\n`)
    const run = () =>
      setUp(guest, {
        ansible_user: "ciadmin",
        firstmate_key_line: line,
      })

    const first = run()

    expect(first.output).toContain("failed=0")
    expect(fs.readFileSync(file, "utf8")).toBe(`${operator}\r\n${line}\r\n`)
    // The snapshot is taken of the powered-off disk, so the line has to be there before the shutdown.
    expect(
      fs.readFileSync(path.join(guest.root, "keys-at-shutdown"), "utf8"),
    ).toBe(`${operator}\r\n${line}\r\n`)

    const second = run()

    expect(second.output).toContain("failed=0")
    expect(fs.readFileSync(file, "utf8")).toBe(`${operator}\r\n${line}\r\n`)
  }, 240_000)

  // The snapshot follows a successful play alone, so each of these saves none.
  test.each([
    ["Windows is not activated", { license: 5 }, "not activated"],
    [
      "Tailscale is installed",
      { services: ["Tailscale"] },
      "Tailscale is installed",
    ],
    ["remote desktop is on", { rdpDenied: 0 }, "remote desktop is on"],
    [
      "the runner's hash differs",
      { runnerHash: "0".repeat(64) },
      "not the published",
    ],
  ])(
    "fails and does not shut down when %s",
    (_name, setup, reason) => {
      const guest = windowsGuest(setup)

      const { status, output } = setUp(guest)

      expect(output).toContain(reason)
      expect(status).not.toBe(0)
      expect(shutdowns(guest.calls())).toEqual([])
    },
    120_000,
  )
})

// Intent: refresh updates Windows, Git, Go and the runner, and a failed update saves nothing.
describePlay("deploy.yml for a refresh", () => {
  const refresh = (guest: ReturnType<typeof windowsGuest>) =>
    setUp(guest, { update_windows: true })

  test("updates Windows, Go, Git and the runner, then shuts down", () => {
    const guest = windowsGuest()

    const { status, output } = refresh(guest)

    expect(output).toContain("failed=0")
    expect(status).toBe(0)
    const calls = guest.calls().join("\n")
    expect(calls).toContain("win_updates * reboot=True")
    expect(calls).toContain("upgrade --id GoLang.Go")
    expect(calls).toContain("upgrade --id Git.Git")
    expect(calls).toContain("Expand-Archive")
    expect(shutdowns(guest.calls())).toEqual(["shutdown /s /t 15"])
  }, 120_000)

  // Intent: a refresh must not stop for good because winget cannot open its sources.
  test("updates Go and Git from their own installers when winget cannot open its sources", () => {
    const guest = windowsGuest({ wingetSources: false })

    const { status, output } = refresh(guest)

    expect(output).toContain("failed=0")
    expect(status).toBe(0)
    const calls = guest.calls().join("\n")
    expect(calls).toMatch(/msiexec\.exe \/i .*go1\.26\.1\.windows-amd64\.msi/)
    expect(calls).toMatch(/Git-2\.52\.0-64-bit\.exe \/VERYSILENT/)
    expect(shutdowns(guest.calls())).toEqual(["shutdown /s /t 15"])
  }, 120_000)

  test.each([
    ["Windows Update fails", { updatesFail: true }, "Windows Update failed"],
    [
      "a winget upgrade fails",
      { wingetUpgradeExit: 1 },
      "winget upgrade GoLang.Go failed",
    ],
  ])(
    "stops without shutting down when %s",
    (_name, setup, reason) => {
      const guest = windowsGuest(setup)

      const { status, output } = refresh(guest)

      expect(output).toContain(reason)
      expect(status).not.toBe(0)
      expect(shutdowns(guest.calls())).toEqual([])
    },
    120_000,
  )
})

describeWithPwsh("guest.ps1", () => {
  // Every LicenseStatus Windows reports, and no key at all, before and after it is asked
  // to activate. Only 1 is licensed.
  test("lets a snapshot through only for an activated Windows, over every status", () => {
    const statuses = ["$null", "0", "1", "2", "3", "4", "5", "6"]
    const guest = windowsGuest()

    const { output } = runFunctions(
      guest,
      `foreach ($before in ${statuses.join(",")}) {
        foreach ($after in ${statuses.join(",")}) {
          $s = Read-State; $s.license = $before; $s.licenseAfterActivation = $after; Write-State $s
          $passed = $true
          try { Assert-Activated } catch { $passed = $false }
          "case $before/$after $passed"
        }
      }`,
    )

    const cases = output.split("\n").filter((line) => line.startsWith("case "))
    expect(cases).toHaveLength(64)
    expect(cases.filter((line) => line.endsWith("True"))).toEqual(
      cases.filter((line) => {
        const [before, after] = line.split(" ")[1].split("/")
        // A status of nothing leaves what the stand-in had.
        return before === "1" || after === "1"
      }),
    )
  }, 120_000)

  test.each(["1.24.9", "1.9", null])(
    "installs Go when the guest has %s",
    (goVersion) => {
      const guest = windowsGuest({ goVersion })

      const { output } = runFunctions(
        guest,
        `try { Install-Go -Minimum '1.25' -WingetId 'GoLang.Go' } catch { $_.Exception.Message }`,
      )

      // The stand-in winget installs nothing, so the version check after it refuses.
      expect(guest.calls().join("\n")).toContain("install --id GoLang.Go")
      expect(output).toContain("Go 1.25 or newer is not there")
    },
    120_000,
  )

  test.each(["1.25.0", "1.26.1"])(
    "keeps Go %s",
    (goVersion) => {
      const guest = windowsGuest({ goVersion })

      const { output } = runFunctions(
        guest,
        `"changed $(Install-Go -Minimum '1.25' -WingetId 'GoLang.Go')"`,
      )

      expect(output).toContain("changed False")
      expect(guest.calls()).toEqual([])
    },
    120_000,
  )

  // Intent: a first deploy must not stop at Go because winget cannot open its sources.
  test("installs Go from go.dev when winget cannot open its sources", () => {
    const guest = windowsGuest({ goVersion: null, wingetSources: false })

    const { output } = runFunctions(
      guest,
      `"changed $(Install-Go -Minimum '1.25' -WingetId 'GoLang.Go')"`,
    )

    expect(output).toContain("changed True")
    expect(guest.calls().join("\n")).toMatch(
      /msiexec\.exe \/i .*go1\.26\.1\.windows-amd64\.msi.* \/qn/,
    )
  }, 120_000)

  test("runs no Go installer whose hash is not the published one", () => {
    const guest = windowsGuest({
      goVersion: null,
      wingetSources: false,
      goHash: "0".repeat(64),
    })

    const { output } = runFunctions(
      guest,
      `try { Install-Go -Minimum '1.25' -WingetId 'GoLang.Go' } catch { $_.Exception.Message }`,
    )

    expect(output).toContain("is not the published file")
    expect(guest.calls().join("\n")).not.toContain("msiexec")
  }, 120_000)

  // A shell stand-in cannot exit with winget's 32-bit code, so the function that runs it
  // is replaced here.
  test("leaves the package to its installer when the upgrade itself loses the sources", () => {
    const guest = windowsGuest()

    const { output } = runFunctions(
      guest,
      `function Invoke-Winget { param($Winget, [string[]]$Arguments)
         [pscustomobject]@{ ExitCode = $(if ($Arguments[0] -eq 'upgrade') { -1978335157 } else { 0 }); Output = '' } }
       "handled $(Update-WingetPackage -Id 'GoLang.Go')"`,
    )

    expect(output).toContain("handled False")
  }, 120_000)

  test("unpacks no runner whose hash is not the published one", () => {
    const guest = windowsGuest({
      users: ["ciadmin", "c4-runner"],
      runnerHash: "0".repeat(64),
    })

    const { output } = runFunctions(
      guest,
      `try { Install-RunnerFiles '${guest.runnerRoot}' 'c4-runner' } catch { $_.Exception.Message }`,
    )

    expect(output).toContain("not the published")
    expect(guest.calls()).not.toContain("Expand-Archive")
    expect(fs.existsSync(guest.runnerRoot)).toBe(false)
  }, 120_000)

  test("refuses a runner parent folder somebody else made", () => {
    const guest = windowsGuest({ users: ["ciadmin", "c4-runner"] })
    fs.mkdirSync(path.dirname(guest.runnerRoot))

    const { output } = runFunctions(
      guest,
      `try { Install-RunnerFiles '${guest.runnerRoot}' 'c4-runner' } catch { $_.Exception.Message }`,
    )

    expect(output).toContain("not the administrators")
    expect(guest.calls()).not.toContain("Expand-Archive")
  }, 120_000)

  test("lets the jobs' user change the runner folder but not its permissions", () => {
    const guest = windowsGuest({ users: ["ciadmin", "c4-runner"] })

    const { output } = runFunctions(
      guest,
      `Install-RunnerFiles '${guest.runnerRoot}' 'c4-runner'
       $s = Read-State
       $rule = $s.acl['${guest.runnerRoot}'].rules | Where-Object { $_.sid -eq 'S-1-5-21-1-2-3-1001' }
       "granted $($rule.rights)"
       $rule.rights = 'F'; Write-State $s
       try { Assert-TrustedFolder '${guest.runnerRoot}' 'c4-runner' -UserMayWrite; 'trusted' } catch { 'refused' }`,
    )

    expect(output).toContain("granted M")
    expect(output).toContain("refused")
  }, 120_000)
})
