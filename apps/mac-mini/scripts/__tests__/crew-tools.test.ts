import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent (HOO-1160): the deploy installs and checks the build tools crew tasks on the Mac mini lacked: Yarn and
// pnpm that follow a project's pin, goimports, and the Cypress and Playwright browsers, with Docker Desktop
// running. The real tasks and the real checks run; fixtures/crew-tools-stand-in.sh stands in for the programs.
const part = path.join(__dirname, "..", "..", "src", "deployment", "part.yml")
const standIn = path.join(__dirname, "fixtures", "crew-tools-stand-in.sh")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const tools = [
  "Corepack 0.37.0 answers",
  "Yarn is the release a project names, and Yarn 4 outside a project",
  "pnpm is the release a project names, and pnpm 11 outside a project",
  "goimports is on the path and adds a missing import",
  "Cypress 16.1.0's browser starts",
  "Playwright 1.62.1's Chromium and WebKit draw a page, and its FFmpeg starts",
  "Docker Desktop opens when the admin signs in",
  "Docker Desktop's engine answers",
]
const everyInstall = [
  "npm install --global --ignore-scripts corepack@0.37.0",
  "corepack enable yarn",
  "corepack download yarn@4.16.0",
  "corepack download yarn@4.19.0",
  "corepack enable pnpm",
  "corepack download pnpm@11.1.2",
  "corepack download pnpm@11.31.0",
  "brew install --formula goimports",
  "npx --yes --ignore-scripts -- cypress@16.1.0 install",
  "npm install playwright@1.62.1",
  "playwright install chromium webkit",
]
const itemFile = "home/Library/LaunchAgents/com.mac-mini.docker-desktop.plist"
const loadDocker = "launchctl bootstrap com.mac-mini.docker-desktop.plist"

type Mac = {
  root: string
  state: (name: string) => string
  deploy: () => {
    rc: number
    output: string
    reported: string[]
    calls: string[]
  }
}

const withMac = (use: (mac: Mac) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "mac-mini-crew-tools-"))
  try {
    execFileSync(standIn, ["setup", root])
    const state = (name: string) => path.join(root, "state", name)
    const deploy = () => {
      writeFileSync(state("calls"), "")
      const result = spawnSync(
        "ansible-playbook",
        [
          "-c",
          "local",
          "-i",
          "localhost,",
          "-e",
          JSON.stringify({
            mac_mini_part: "crew-tools",
            admin_username: "andrew",
            admin_home: path.join(root, "home"),
            crew_tools_shell: path.join(root, "shell"),
            devtools_homebrew: path.join(root, "bin", "brew"),
            ansible_remote_tmp: path.join(root, "remote"),
          }),
          part,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ANSIBLE_NOCOLOR: "1",
            HOME: path.join(root, "home"),
            CREW_TOOLS_STAND_IN: path.join(root, "state"),
            PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
          },
        },
      )
      const output = `${result.stdout}${result.stderr}`
      return {
        rc: result.status ?? -1,
        output,
        reported: [
          ...output.matchAll(/"msg": "((?:PASS|FAIL) - [^"]*?)\.? ?"/g),
        ].map((match) => match[1]),
        calls: readFileSync(state("calls"), "utf8").split("\n").filter(Boolean),
      }
    }
    use({ root, state, deploy })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("the crew-tools part", () => {
  it("installs every missing tool and starts Docker, and a second run changes nothing", () => {
    withMac(({ deploy }) => {
      const first = deploy()
      expect(first.calls).toEqual([...everyInstall, loadDocker])
      expect(first.reported).toEqual(tools.map((tool) => `PASS - ${tool}`))
      expect(first.rc).toBe(0)

      const second = deploy()
      expect(second.calls).toEqual([])
      expect(second.output).toMatch(/changed=0\b/)
      expect(second.rc).toBe(0)
    })
  })

  // ps5-mqtt pins Yarn 4.16.0 and carries no release of its own; Volta's one default Yarn (4.19.0) wanted to
  // rewrite its lockfile.
  it("replaces a Yarn that ignores the release a project names, and installs nothing else", () => {
    withMac(({ root, deploy }) => {
      deploy()
      const yarn = path.join(root, "home", ".local", "bin", "yarn")
      rmSync(yarn)
      writeFileSync(yarn, "#!/bin/sh\necho 4.19.0\n", { mode: 0o755 })
      const result = deploy()
      expect(result.calls).toEqual(["corepack enable yarn"])
      expect(result.rc).toBe(0)
    })
  })

  it("fails and names a tool that is still missing after its install", () => {
    withMac(({ state, deploy }) => {
      writeFileSync(state("brew-does-nothing"), "")
      const result = deploy()
      expect(result.rc).not.toBe(0)
      expect(result.reported.filter((line) => line.startsWith("FAIL"))).toEqual(
        [expect.stringContaining(`FAIL - ${tools[3]}`)],
      )
    })
  })

  // The stand-in's plain `docker info` always answers, from another engine.
  it("starts Docker Desktop again when its own engine is down and another one answers", () => {
    withMac(({ state, deploy }) => {
      deploy()
      rmSync(state("docker-running"))
      const result = deploy()
      expect(result.calls).toEqual(["launchctl kickstart"])
      expect(result.rc).toBe(0)
    })
  })

  // A run that stopped after it wrote the item's file leaves launchd holding the item from before.
  it("replaces a loaded start-up item that differs from its file, and then changes nothing", () => {
    withMac(({ root, state, deploy }) => {
      deploy()
      const intended = readFileSync(path.join(root, itemFile), "utf8")
      writeFileSync(
        state("loaded-item"),
        intended.replace("/Applications/Docker.app", "/Applications/Old.app"),
      )
      expect(deploy().calls).toEqual(["launchctl bootout", loadDocker])
      expect(readFileSync(state("loaded-item"), "utf8")).toBe(intended)
      expect(deploy().calls).toEqual([])
    })
  })

  // Somebody can turn the item off for the next sign-in while it stays loaded. The deploy leaves that as it is.
  it("fails on a start-up item that was turned off, and neither unloads nor loads it", () => {
    withMac(({ state, deploy }) => {
      deploy()
      writeFileSync(state("turned-off"), "")
      const result = deploy()
      expect(result.rc).not.toBe(0)
      expect(result.calls).toEqual([])
      expect(result.output).toContain("is turned off on the Mac")
    })
  })

  // macOS starts apps only in a signed-in session, so the deploy says what to do instead of waiting for Docker.
  it("installs the other tools and says to sign in when nobody is signed in at the Mac", () => {
    withMac(({ state, deploy }) => {
      writeFileSync(state("signed-out"), "")
      const result = deploy()
      expect(result.rc).not.toBe(0)
      expect(result.calls).toEqual(everyInstall)
      expect(result.output).toContain("Nobody is signed in at the Mac")
    })
  })
})
