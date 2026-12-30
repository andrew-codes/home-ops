import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { secretsSealGenerator } from "../secrets-seal"

// Intent (HOO-1169): the license database export's D1 token is sealed with this
// generator although 1Password does not hold it. A run that names it takes it
// from the environment, and a run of every Secret never drops it from the
// cluster for lack of it.

const references: string[] = []
jest.mock("@ha/configuration-1password", () => {
  const actual = jest.requireActual("@ha/configuration-1password")
  return {
    ...actual,
    sealedOnePasswordConfiguration: {
      ...actual.sealedOnePasswordConfiguration,
      // Only the read is replaced, so no 1Password process can start.
      get: async (name: string) => {
        references.push(name)
        return name === "velero/s3-url"
          ? "https://disposable.example.com"
          : "disposable"
      },
    },
  }
})

const sealedFile =
  "infrastructure/production/secrets/license-db-backup-sealed.yaml"
const index = "infrastructure/production/secrets/kustomization.yaml"
const TOKEN = "disposable-d1-token"

let bin: string
let oldEnv: NodeJS.ProcessEnv
let output: string[]

const tree = () => {
  const result = createTreeWithEmptyWorkspace()
  for (const directory of [
    "secrets",
    "arc",
    "cert-manager-issuers",
    "tailscale-operator",
    "trivy-operator",
    "truenas-csi",
    "velero",
  ]) {
    result.write(
      `infrastructure/production/${directory}/kustomization.yaml`,
      "resources:\n  - already-here.yaml\n",
    )
  }
  return result
}

const sealedInput = () => readFileSync(path.join(bin, "stdin"), "utf8")

beforeEach(() => {
  references.length = 0
  bin = mkdtempSync(path.join(tmpdir(), "seal-environment-"))
  oldEnv = { ...process.env }
  delete process.env.CLOUDFLARE_D1_EXPORT_TOKEN
  delete process.env.LICENSE_BACKUP_B2_KEY_ID
  delete process.env.LICENSE_BACKUP_B2_APPLICATION_KEY
  delete process.env.DOCS_WATCH_ATLASSIAN_EMAIL
  delete process.env.DOCS_WATCH_ATLASSIAN_TOKEN
  delete process.env.DOCS_WATCH_OWNER_ACCOUNT_ID
  process.env.STAND_IN = bin
  process.env.PATH = `${bin}:${process.env.PATH}`
  // Stands in for kubeseal: keeps what it was handed and answers a sealed file.
  writeFileSync(
    path.join(bin, "kubeseal"),
    `#!/bin/sh
printf '%s\\n' "$*" >>"$STAND_IN/args"
cat >>"$STAND_IN/stdin"
echo >>"$STAND_IN/stdin"
printf 'kind: SealedSecret\\n'
`,
  )
  chmodSync(path.join(bin, "kubeseal"), 0o755)
  expect(
    spawnSync("which", ["kubeseal"], { encoding: "utf8", env: process.env })
      .stdout,
  ).toBe(`${path.join(bin, "kubeseal")}\n`)
  output = []
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    jest
      .spyOn(console, method)
      .mockImplementation((...args) => output.push(args.join(" ")))
  }
})

afterEach(() => {
  process.env = oldEnv
  jest.restoreAllMocks()
  rmSync(bin, { recursive: true, force: true })
})

test("Naming the Secret seals the token from the environment and reads no 1Password field.", async () => {
  process.env.CLOUDFLARE_D1_EXPORT_TOKEN = `${TOKEN}\n`
  const repository = tree()

  await secretsSealGenerator(repository, {
    env: "production",
    secret: "license-db-backup",
  })

  expect(references).toEqual([])
  expect(JSON.parse(sealedInput())).toEqual({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "license-db-backup", namespace: "default" },
    data: { "api-token": Buffer.from(TOKEN).toString("base64") },
  })
  expect(readFileSync(path.join(bin, "args"), "utf8")).not.toContain(TOKEN)
  expect(output.join("\n")).not.toContain(TOKEN)
  expect(repository.read(sealedFile, "utf8")).toBe("kind: SealedSecret\n")
  expect(repository.read(index, "utf8")).toContain(
    "license-db-backup-sealed.yaml",
  )
  expect(repository.read(index, "utf8")).toContain("already-here.yaml")
})

test("Naming the Secret without the variable fails and writes nothing.", async () => {
  const repository = tree()

  await expect(
    secretsSealGenerator(repository, {
      env: "production",
      secret: "license-db-backup",
    }),
  ).rejects.toThrow("CLOUDFLARE_D1_EXPORT_TOKEN")

  expect(repository.exists(sealedFile)).toBe(false)
  expect(repository.read(index, "utf8")).toBe(
    "resources:\n  - already-here.yaml\n",
  )
})

test("A run of every Secret without the variable keeps the sealed token and lists it.", async () => {
  const repository = tree()
  repository.write(sealedFile, "kind: SealedSecret # committed\n")

  await secretsSealGenerator(repository, { env: "production" })

  expect(repository.read(sealedFile, "utf8")).toBe(
    "kind: SealedSecret # committed\n",
  )
  expect(repository.read(index, "utf8")).toContain(
    "  - license-db-backup-sealed.yaml",
  )
})

test("A run of every Secret before the token was ever sealed lists no file for it.", async () => {
  const repository = tree()

  await secretsSealGenerator(repository, { env: "production" })

  expect(repository.exists(sealedFile)).toBe(false)
  expect(repository.read(index, "utf8")).not.toContain("license-db-backup")
})

test("The CI cluster's seal never holds the token.", async () => {
  process.env.CLOUDFLARE_D1_EXPORT_TOKEN = TOKEN
  const repository = tree()

  await expect(
    secretsSealGenerator(repository, {
      env: "ci",
      secret: "license-db-backup",
    }),
  ).rejects.toThrow("No registered field belongs to a Secret named")
})

// Intent (the review's answered question, "check Backblaze directly; maintain
// read-only access"): the check's key reaches the cluster sealed, from Infinitary
// Secrets and not from 1Password.
test("Naming the Backblaze check's Secret seals both halves of its key from the environment.", async () => {
  process.env.LICENSE_BACKUP_B2_KEY_ID = "disposable-key-id"
  process.env.LICENSE_BACKUP_B2_APPLICATION_KEY = "disposable-application-key"
  const repository = tree()

  await secretsSealGenerator(repository, {
    env: "production",
    secret: "license-db-backup-offsite",
  })

  expect(references).toEqual([])
  expect(JSON.parse(sealedInput())).toEqual({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "license-db-backup-offsite", namespace: "default" },
    data: {
      "key-id": Buffer.from("disposable-key-id").toString("base64"),
      "application-key": Buffer.from("disposable-application-key").toString(
        "base64",
      ),
    },
  })
  expect(output.join("\n")).not.toContain("disposable-application-key")
  expect(repository.read(index, "utf8")).toContain(
    "license-db-backup-offsite-sealed.yaml",
  )
})

// Intent (HOO-1393, sealing the docs watch job's sign-in): its Secret holds three
// values from the environment, and a run that has only some of them must not
// replace the whole Secret with a partial one.
test("A run of every Secret with only one of a Secret's variables keeps the sealed file as it is.", async () => {
  process.env.DOCS_WATCH_ATLASSIAN_TOKEN = "disposable-atlassian-token"
  const repository = tree()
  const watchFile = "infrastructure/production/secrets/docs-watch-sealed.yaml"
  repository.write(watchFile, "kind: SealedSecret # committed\n")

  await secretsSealGenerator(repository, { env: "production" })

  expect(repository.read(watchFile, "utf8")).toBe(
    "kind: SealedSecret # committed\n",
  )
  expect(
    repository.read(index, "utf8")!.split("docs-watch-sealed.yaml"),
  ).toHaveLength(2)
  expect(sealedInput()).not.toContain('"docs-watch"')
})
