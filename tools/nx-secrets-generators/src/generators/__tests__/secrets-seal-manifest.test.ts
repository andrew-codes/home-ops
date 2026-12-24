import {
  sealedOnePasswordConfiguration,
  toOnePasswordReference,
} from "@ha/configuration-1password"
import { Tree } from "@nx/devkit"
import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { secretsSealGenerator } from "../secrets-seal"

// Intent: a run that names one manifest reads only that manifest's registered
// 1Password fields, hands their values to kubeseal on standard input only, and
// writes only that sealed file and its resources entry, so that someone who may
// not see the vault can be given the run.

const env = "production"
const infrastructure = `infrastructure/${env}`

// The directory each manifest is sealed into, as the repository lays them out.
const directoryOf: Record<string, string> = {
  "tailscale-operator-oauth": "tailscale-operator",
  truenas: "truenas-csi",
  "cloudflare-dns": "cert-manager-issuers",
  velero: "velero",
  "velero-repo-credentials": "velero",
}

const registered = sealedOnePasswordConfiguration.getNames()
const manifests = [...new Set(registered.map((name) => name.split("/")[0]))]
const referencesOf = (manifest: string) =>
  registered
    .filter((name) => name.split("/")[0] === manifest)
    .map((name) => toOnePasswordReference(name, "home-ops"))

// What the stand-in vault returns for a reference. Each holds "disposable", so
// any copy of any value, plain or base64, can be searched for.
const valueOf = (reference: string) =>
  reference === "op://home-ops/velero/s3-url"
    ? "https://disposable.example.com"
    : `disposable-${reference.replace(/[^a-z0-9]/gi, "-")}`

const mockReferences: string[] = []
const mockValues = new Map<string, string>()

// Only the read is replaced, so no 1Password process can start from this file.
// The registered names and their references are the repository's own.
jest.mock("@ha/configuration-1password", () => {
  const actual = jest.requireActual("@ha/configuration-1password")
  return {
    ...actual,
    sealedOnePasswordConfiguration: {
      ...actual.sealedOnePasswordConfiguration,
      get: async (name: string) => {
        const reference = actual.toOnePasswordReference(name, "home-ops")
        mockReferences.push(reference)
        return mockValues.get(reference) ?? valueOf(reference)
      },
    },
  }
})

const hasKubeseal = spawnSync("which", ["kubeseal"]).status === 0

describe("secrets-seal generator naming one manifest", () => {
  let bin: string
  let oldEnv: NodeJS.ProcessEnv
  let output: string[]
  const spies: jest.SpyInstance[] = []

  const log = (file: string) =>
    existsSync(path.join(bin, file))
      ? readFileSync(path.join(bin, file), "utf8")
      : ""
  const standIn = (name: string, script: string) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`)
    chmodSync(path.join(bin, name), 0o755)
  }

  const kubesealSucceeds = `printf '%s\\n' "$*" >>"$STAND_IN/args"
cat >>"$STAND_IN/stdin"
printf 'kind: SealedSecret\\n'`

  // A tree with every directory's kustomization.yaml, each listing one resource
  // that must survive.
  const repository = () => {
    const tree = createTreeWithEmptyWorkspace()
    for (const directory of ["secrets", ...Object.values(directoryOf)]) {
      tree.write(
        `${infrastructure}/${directory}/kustomization.yaml`,
        "resources:\n  - already-here.yaml\n",
      )
    }
    return tree
  }

  const changes = (tree: Tree, before: Map<string, string>) =>
    tree
      .listChanges()
      .filter((c) => c.content?.toString() !== before.get(c.path))
      .map((c) => c.path)
      .sort()

  const contents = (tree: Tree) =>
    new Map(tree.listChanges().map((c) => [c.path, String(c.content)]))

  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "seal-manifest-"))
    oldEnv = { ...process.env }
    process.env.STAND_IN = bin
    process.env.PATH = `${bin}:${process.env.PATH}`
    mockReferences.length = 0
    mockValues.clear()
    standIn("kubeseal", kubesealSucceeds)
    output = []
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        jest
          .spyOn(console, method)
          .mockImplementation((...args) => output.push(args.join(" "))),
      )
    }
  })

  afterEach(() => {
    process.env = oldEnv
    spies.splice(0).forEach((spy) => spy.mockRestore())
    rmSync(bin, { recursive: true, force: true })
  })

  const expectNoValue = (text: string, manifest: string) => {
    for (const reference of referencesOf(manifest)) {
      const value = valueOf(reference)
      expect(text).not.toContain(value)
      expect(text).not.toContain(Buffer.from(value).toString("base64"))
    }
    expect(text).not.toContain("disposable")
    expect(text).not.toContain(Buffer.from("disposable").toString("base64"))
  }

  test("reads the fields of the named manifest, typed from the vault's layout.", async () => {
    await secretsSealGenerator(repository(), {
      env,
      manifest: "grafana-admin",
    })

    expect(mockReferences).toEqual([
      "op://home-ops/grafana-admin/admin-password",
      "op://home-ops/grafana-admin/admin",
    ])
  })

  test.each(manifests)(
    "reads and writes only what belongs to %s.",
    async (manifest) => {
      const tree = repository()
      const before = contents(tree)
      const directory = `${infrastructure}/${directoryOf[manifest] ?? "secrets"}`

      await secretsSealGenerator(tree, { env, manifest })
      // A second run must not list the sealed file twice.
      await secretsSealGenerator(tree, { env, manifest })

      expect(mockReferences).toEqual([
        ...referencesOf(manifest),
        ...referencesOf(manifest),
      ])
      expect(changes(tree, before)).toEqual(
        [
          `${directory}/kustomization.yaml`,
          `${directory}/${manifest}-sealed.yaml`,
        ].sort(),
      )
      expect(
        tree.read(`${directory}/kustomization.yaml`)?.toString(),
      ).toEqual(
        `resources:\n  - already-here.yaml\n  - ${manifest}-sealed.yaml\n`,
      )
      // The values did reach kubeseal, and nothing else.
      expect(log("stdin")).toContain(`"name":"${manifest}"`)
      expectNoValue(
        [
          log("args"),
          ...output,
          ...tree.listChanges().map((c) => String(c.content)),
        ].join("\n"),
        manifest,
      )
    },
  )

  test.each(manifests)(
    "writes nothing and repeats no value when kubeseal fails for %s.",
    async (manifest) => {
      standIn("kubeseal", `echo "$*" >>"$STAND_IN/args"\ncat >&2\nexit 1`)
      const tree = repository()
      const before = contents(tree)

      const error = await secretsSealGenerator(tree, { env, manifest }).catch(
        (e: Error) => e,
      )

      expect(String(error)).toContain(`kubeseal could not seal ${manifest}`)
      expect(changes(tree, before)).toEqual([])
      expectNoValue(
        [log("args"), String(error), ...output].join("\n"),
        manifest,
      )
    },
  )

  test("names the field and not the value of an invalid velero URL.", async () => {
    mockValues.set("op://home-ops/velero/s3-url", "disposable.example.com")

    await expect(
      secretsSealGenerator(repository(), { env, manifest: "velero" }),
    ).rejects.toThrow(/velero\/s3-url must be a URL(?!.*disposable)/)
  })

  test("fails when the sealed file cannot be listed, so the run does not read as sealed.", async () => {
    await expect(
      secretsSealGenerator(createTreeWithEmptyWorkspace(), {
        env,
        manifest: "unpoller",
      }),
    ).rejects.toThrow("infrastructure/production/secrets/kustomization.yaml")
  })

  test.each([
    "",
    "grafana",
    "grafana-admin/admin",
    "pihole*",
    "Unpoller",
    "constructor",
    "k8s",
  ])("refuses the unregistered name %j before reading.", async (manifest) => {
    const tree = repository()
    const before = contents(tree)

    await expect(
      secretsSealGenerator(tree, { env, manifest }),
    ).rejects.toThrow(`No registered secret belongs to a manifest named`)
    expect(mockReferences).toEqual([])
    expect(changes(tree, before)).toEqual([])
  })

  // kubeseal is absent in CI. The stand-in swaps only the certificate for one
  // whose private key the test holds, so the generator's own flags apply.
  ;(hasKubeseal ? test : test.skip)(
    "seals a value that unseals only under its own namespace and name.",
    async () => {
      const real = spawnSync("which", ["kubeseal"], {
        env: oldEnv,
        encoding: "utf8",
      }).stdout.trim()
      const key = path.join(bin, "key.pem")
      const certificate = path.join(bin, "cert.pem")
      expect(
        spawnSync("openssl", [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=disposable",
          "-keyout",
          key,
          "-out",
          certificate,
        ]).status,
      ).toBe(0)
      standIn(
        "kubeseal",
        `for arg; do
  shift
  case "$arg" in --cert=*) set -- "$@" "--cert=${certificate}" ;; *) set -- "$@" "$arg" ;; esac
done
exec "${real}" "$@"`,
      )
      const tree = repository()
      await secretsSealGenerator(tree, { env, manifest: "velero" })
      const sealed = String(
        tree.read(`${infrastructure}/velero/velero-sealed.yaml`),
      )
      const unseal = (input: string) =>
        spawnSync(
          real,
          ["--recovery-unseal", "--recovery-private-key", key],
          { input, encoding: "utf8" },
        )

      expect(unseal(sealed).status).toBe(0)
      for (const moved of [
        sealed.replace(/namespace: velero/g, "namespace: default"),
        sealed.replace(/name: velero$/gm, "name: other"),
      ]) {
        expect(moved).not.toBe(sealed)
        expect(unseal(moved).status).not.toBe(0)
      }
    },
  )
})
