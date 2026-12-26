import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the first mate's choice (a) on the Mac mini deploy's failed run: the 1Password vault the deploy and
// verify read is home-ops when OP_VAULT is not set, and a vault that is set is kept. The app's Secrets run does
// not pass OP_VAULT to the program, so the failure was the missing vault name. --log-folder keeps the run's
// output in a file the app's Secrets keeps (the output otherwise goes only to its recipient).
const deployScript = path.join(__dirname, "..", "deploy.sh")

// The deploy script starts `yarn node apps/mac-mini/scripts/deploy-entry.js ...` from the checkout's top folder.
// This stand-in yarn records the vault it was started with and the arguments, and prints the vault.
const standInYarn = `#!/bin/bash
echo "vault=$OP_VAULT"
echo "args=$*"
`

const runDeploy = (
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } => {
  const root = mkdtempSync(path.join(tmpdir(), "vault-default-"))
  try {
    const bin = path.join(root, "bin")
    const checkout = path.join(root, "checkout")
    mkdirSync(bin)
    mkdirSync(path.join(checkout, "apps", "mac-mini", "scripts"), {
      recursive: true,
    })
    writeFileSync(
      path.join(checkout, "apps", "mac-mini", "scripts", "deploy-entry.js"),
      "",
    )
    writeFileSync(path.join(bin, "yarn"), standInYarn)
    chmodSync(path.join(bin, "yarn"), 0o755)
    const inherited: NodeJS.ProcessEnv = { ...process.env }
    delete inherited.OP_VAULT
    const result = spawnSync("bash", [deployScript, ...args], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        ...inherited,
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
      },
    })
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("the 1Password vault the deploy reads", () => {
  it("is home-ops when OP_VAULT is not set", () => {
    const result = runDeploy([])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("vault=home-ops")
  })

  it("keeps a vault that is set", () => {
    const result = runDeploy([], { OP_VAULT: "another-vault" })
    expect(result.stdout).toContain("vault=another-vault")
  })

  it("keeps the deploy's output in the log folder named with --log-folder, and does not pass the option on", () => {
    const root = mkdtempSync(path.join(tmpdir(), "vault-log-"))
    try {
      const logFolder = path.join(root, "run")
      const result = runDeploy([
        `--log-folder=${logFolder}`,
        "--host=192.0.2.10",
      ])
      expect(result.status).toBe(0)
      // Owner-only: the folder and the log are not readable by other users.
      expect(statSync(logFolder).mode & 0o777).toBe(0o700)
      expect(statSync(path.join(logFolder, "deploy.log")).mode & 0o777).toBe(
        0o600,
      )
      const log = readFileSync(path.join(logFolder, "deploy.log"), "utf8")
      expect(log).toContain("vault=home-ops")
      expect(log).toContain(
        "args=node apps/mac-mini/scripts/deploy-entry.js --host=192.0.2.10",
      )
      expect(log).not.toContain("--log-folder")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("refuses a log folder that is not absolute", () => {
    const result = runDeploy(["--log-folder=relative/run"])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("--log-folder must be an absolute folder.")
  })
})

describe("verify's 1Password vault", () => {
  const savedVault = process.env.OP_VAULT
  afterEach(() => {
    if (savedVault === undefined) delete process.env.OP_VAULT
    else process.env.OP_VAULT = savedVault
  })

  // The Mac's address is read through the vault before any check runs, so the vault seen there is the one used.
  const verifyWithVault = async (
    vault: string | undefined,
  ): Promise<string | undefined> => {
    let seen: string | undefined = "not read"
    jest.resetModules()
    jest.doMock("../host", () => ({
      withHost: async (
        _api: unknown,
        _options: unknown,
        use: (host: unknown) => unknown,
      ) => {
        seen = process.env.OP_VAULT
        return use({ ip: "192.0.2.10", hostVars: {}, secretVars: {} })
      },
    }))
    jest.doMock("../playbook", () => ({
      runPlaybook: jest.fn().mockResolvedValue(undefined),
    }))
    if (vault === undefined) delete process.env.OP_VAULT
    else process.env.OP_VAULT = vault
    const { default: verify } = await import("../verify")
    await verify({} as never, undefined, {})
    return seen
  }

  it("reads home-ops when OP_VAULT is not set", async () => {
    expect(await verifyWithVault(undefined)).toBe("home-ops")
  })

  it("keeps a vault that is set", async () => {
    expect(await verifyWithVault("another-vault")).toBe("another-vault")
  })
})
