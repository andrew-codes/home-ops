import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  deployCrewTools,
  inheritedCache,
  itemFile,
} from "../../test-support/crew-tools-mac"

// Intent (HOO-1160): the deploy installs and checks the build tools crew tasks on the Mac mini lacked: Yarn and
// pnpm that follow a project's pin, goimports, and the Cypress and Playwright browsers, with Docker Desktop
// running. The real tasks and the real checks run; fixtures/crew-tools-stand-in.sh stands in for the programs.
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
  "npm install cypress@16.1.0",
  "cypress install",
  "npm install playwright@1.62.1",
  "playwright install chromium webkit",
]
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
      const result = deployCrewTools(root)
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
    withMac(({ root, deploy }) => {
      const first = deploy()
      expect(first.calls).toEqual([...everyInstall, loadDocker])
      expect(first.reported).toEqual(tools.map((tool) => `PASS - ${tool}`))
      expect(first.rc).toBe(0)

      const second = deploy()
      expect(second.calls).toEqual([])
      expect(second.output).toMatch(/changed=0\b/)
      expect(second.rc).toBe(0)
      expect(existsSync(path.join(root, inheritedCache))).toBe(false)
    })
  })

  // The admin's shell can name another cache. Each tool looks there by its own rules, so the
  // tools in the usual cache do not count.
  it.each([
    [
      'COREPACK_HOME="$HOME/caches" XDG_CACHE_HOME="$HOME/other"',
      "caches/v1/yarn/4.19.0",
      everyInstall.slice(1, 7),
    ],
    [
      'XDG_CACHE_HOME="$HOME/caches" LOCALAPPDATA="$HOME/other"',
      "caches/node/corepack/v1/yarn/4.19.0",
      everyInstall.slice(1, 7),
    ],
    [
      'LOCALAPPDATA="$HOME/caches"',
      "caches/node/corepack/v1/yarn/4.19.0",
      everyInstall.slice(1, 7),
    ],
    [
      'CYPRESS_CACHE_FOLDER="~/caches"',
      "caches/16.1.0",
      everyInstall.slice(8, 10),
    ],
    [
      'npm_config_cypress_cache_folder="$HOME/caches"',
      "caches/16.1.0",
      everyInstall.slice(8, 10),
    ],
    [
      'PLAYWRIGHT_BROWSERS_PATH="$HOME/caches"',
      "caches/webkit",
      everyInstall.slice(10),
    ],
  ])(
    "installs into the cache of a login shell with %s and checks it there",
    (variables, installed, installs) => {
      withMac(({ root, deploy }) => {
        deploy()
        const home = path.join(root, "home")
        writeFileSync(path.join(home, ".profile"), `export ${variables}\n`)
        const result = deploy()
        expect(result.calls).toEqual(installs)
        expect(existsSync(path.join(home, installed))).toBe(true)
        expect(result.rc).toBe(0)
      })
    },
  )

  // A relative cache is another folder in each project. With 0 Playwright looks in its own package, and each project
  // has its own copy of that.
  it.each([
    [
      "COREPACK_HOME=for-corepack CYPRESS_CACHE_FOLDER=for-cypress PLAYWRIGHT_BROWSERS_PATH=for-playwright",
      ["for-corepack", "for-cypress", "for-playwright"],
    ],
    ["PLAYWRIGHT_BROWSERS_PATH=0", ["playwright-core/.local-browsers"]],
    [
      "npm_config_playwright_browsers_path=0",
      ["playwright-core/.local-browsers"],
    ],
  ])(
    "installs no browser and no release with %s, and names the folder",
    (variables, folders) => {
      withMac(({ root, deploy }) => {
        deploy()
        writeFileSync(
          path.join(root, "home", ".profile"),
          `export ${variables}\n`,
        )
        const result = deploy()
        expect(result.rc).not.toBe(0)
        expect(
          result.calls.filter((call) => !call.startsWith("npm install")),
        ).toEqual([])
        for (const folder of folders)
          expect(result.output).toMatch(
            new RegExp(`(not an absolute path|these browsers): \\S*${folder}`),
          )
      })
    },
  )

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

  // Somebody can turn the item off for the next sign-in while it stays loaded. The deploy leaves that as it is,
  // also when it cannot read whether the item is off.
  it.each([
    ["turned-off", "its start-up item is turned off"],
    ["off-list-unreadable", "Could not find domain for user gui: 501"],
  ])(
    "fails with launchd's answer %s, and neither unloads nor loads the start-up item",
    (answer, message) => {
      withMac(({ state, deploy }) => {
        deploy()
        writeFileSync(state(answer), "")
        const result = deploy()
        expect(result.rc).not.toBe(0)
        expect(result.calls).toEqual([])
        expect(result.output).toContain(message)
      })
    },
  )

  // The list stays readable and without the item for the first check and the question that follows it. The deploy
  // stops at the reload, so the change came after both.
  it.each(["turned-off", "off-list-unreadable"])(
    "leaves an old item loaded when launchd's answer becomes %s just before the reload",
    (answer) => {
      withMac(({ state, deploy }) => {
        deploy()
        const old = readFileSync(state("loaded-item"), "utf8").replace(
          "/Applications/Docker.app",
          "/Applications/Old.app",
        )
        writeFileSync(state("loaded-item"), old)
        writeFileSync(state("off-list-changes"), `2 ${answer}\n`)
        const result = deploy()
        expect(result.output.match(/TASK \[.*\]/g)?.at(-1)).toBe(
          "TASK [Load Docker Desktop's start-up item]",
        )
        expect(result.calls).toEqual([])
        expect(readFileSync(state("loaded-item"), "utf8")).toBe(old)
      })
    },
  )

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
