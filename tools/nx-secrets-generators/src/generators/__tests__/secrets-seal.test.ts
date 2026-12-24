import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
import { spawnSync } from "node:child_process"
import { Tree } from "@nx/devkit"
import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { uniq } from "lodash"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { SecretsGeneratorSchema } from "../schema"
import { secretsSealGenerator } from "../secrets-seal"

// Fields a test blanks in the fake vault.
const mockBlank = new Set<string>()

jest.mock("@ha/configuration-1password", () => {
  const names = [
    "dummy-app/token",
    "dummy-app/other",
    "regcred/email",
    "regcred/password",
    "regcred/server",
    "regcred/username",
    "tailscale-operator-oauth/client-id",
    "tailscale-operator-oauth/client-secret",
    "cloudflare-dns/api-token",
    "truenas/csi-api-key",
    "velero/bucket",
    "velero/s3-url",
    "velero/region",
    "velero/key-id",
    "velero/application-key",
    "velero-repo-credentials/repository-password",
  ]
  return {
    sealedOnePasswordConfiguration: {
      getNames: () => names,
      get: async (name: string) =>
        mockBlank.has(name)
          ? ""
          : name === "velero/s3-url"
            ? "https://s3.us-west-000.backblazeb2.com"
            : `dummy-value-of-${name.replace("/", "-")}`,
      set: jest.fn(),
    },
  }
})

const writeTruenasCsiKustomization = (tree: Tree, env: string) => {
  tree.write(
    `infrastructure/${env}/truenas-csi/kustomization.yaml`,
    "resources:\n  - ../../base/truenas-csi\n",
  )
  tree.write(
    `infrastructure/${env}/velero/kustomization.yaml`,
    "resources:\n  - ../../base/velero\n",
  )
}

// Secrets sealed for another namespace are appended to the Kustomization that
// creates it, which must already exist.
const writeIssuersKustomization = (tree: Tree, env: string) => {
  tree.write(
    `infrastructure/${env}/cert-manager-issuers/kustomization.yaml`,
    "resources:\n  - cluster-issuers.yaml\n",
  )
  writeTruenasCsiKustomization(tree, env)
  tree.write(
    `infrastructure/${env}/trivy-operator/kustomization.yaml`,
    "resources:\n  - ../../base/trivy-operator\n",
  )
}

const hasBinary = (name: string) => spawnSync("which", [name]).status === 0

// Puts a kubeseal stand-in that runs this shell script first on PATH for each
// test of the enclosing describe. A kubeseal failure stops the whole run, so a
// test that must reach a later secret cannot depend on whether kubeseal is
// installed: CI has none.
const useKubesealStandIn = (script: string) => {
  let bin: string
  let oldPath: string | undefined

  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "seal-"))
    writeFileSync(path.join(bin, "kubeseal"), `#!/bin/sh\n${script}`)
    chmodSync(path.join(bin, "kubeseal"), 0o755)
    oldPath = process.env.PATH
    process.env.PATH = `${bin}:${oldPath}`
  })

  afterEach(() => {
    process.env.PATH = oldPath
    rmSync(bin, { recursive: true, force: true })
  })
}

const fakeSealedSecret = `printf 'apiVersion: bitnami.com/v1alpha1\\nkind: SealedSecret\\n'\n`

//  These tests can only be run locally as they require a kubectl context and 1Password CLI.
describe("secrets-seal generator", () => {
  let tree: Tree
  const options: SecretsGeneratorSchema = { env: "production" }

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace()
  })

  test.skip("should create sealed k8s secret file for each k8s secret.", async () => {
    await secretsSealGenerator(tree, options)

    expect(
      tree.exists(`./infrastructure/${options.env}/secrets/kustomization.yaml`),
    ).toBe(true)
    expect(
      tree
        .read(`./infrastructure/${options.env}/secrets/kustomization.yaml`)
        ?.toString(),
    ).toEqual(`resources:
${uniq(
  sealedOnePasswordConfiguration.getNames().map((name) => {
    return name.split("/").shift()
  }),
)
  .map((k8sSecretName) => {
    return `  - ${k8sSecretName}-sealed.yaml`
  })
  .join("\n")}`)

    sealedOnePasswordConfiguration.getNames().forEach((name) => {
      const k8sSecretName = name.split("/").shift()
      expect(
        tree.exists(
          `./infrastructure/${options.env}/secrets/${k8sSecretName}-sealed.yaml`,
        ),
      ).toBe(true)
    })
  })
})

// Intent: the signing key and owner password must never be readable in a
// process's arguments or in an error while they are sealed. Stand-ins for
// kubeseal and kubectl record what they were given and then fail, which is the
// path that prints an error. They echo their input back to stderr, as a program
// reporting a bad input can.
describe("secrets-seal generator handing values to other programs", () => {
  let bin: string
  let oldPath: string | undefined
  let consoleError: jest.SpyInstance

  beforeEach(() => {
    bin = mkdtempSync(path.join(tmpdir(), "seal-"))
    for (const name of ["kubeseal", "kubectl"]) {
      writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\necho "$@" >>"${bin}/args"\ntee -a "${bin}/stdin" >&2\nexit 1\n`,
      )
      chmodSync(path.join(bin, name), 0o755)
    }
    oldPath = process.env.PATH
    process.env.PATH = `${bin}:${oldPath}`
    consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined)
  })

  afterEach(() => {
    process.env.PATH = oldPath
    consoleError.mockRestore()
    rmSync(bin, { recursive: true, force: true })
  })

  test("sends values on standard input only, and keeps them out of errors.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, env)
    tree.write(
      `infrastructure/${env}/tailscale-operator/kustomization.yaml`,
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    let thrown = ""
    await secretsSealGenerator(tree, { env }).catch((error: Error) => {
      thrown = error.message
    })

    const value = "dummy-value-of-dummy-app-token"
    const encoded = Buffer.from(value).toString("base64")
    const args = readFileSync(path.join(bin, "args"), "utf8")
    const errors = [thrown, ...consoleError.mock.calls.flat().map(String)].join(
      "\n",
    )
    expect(errors).toContain("kubeseal could not seal dummy-app: exit status 1")
    for (const secret of [value, encoded]) {
      expect(args).not.toContain(secret)
      expect(errors).not.toContain(secret)
    }
    expect(readFileSync(path.join(bin, "stdin"), "utf8")).toContain(encoded)
  })
})

// Intent (a bug fix): a run where kubeseal fails must fail and say which sealed
// file was not updated, so neither a person nor a script calling the generator
// goes on with the old sealed file as if the new value were sealed.
describe("secrets-seal generator when kubeseal fails for one secret", () => {
  const oldSealed = `apiVersion: bitnami.com/v1alpha1
kind: SealedSecret
metadata:
  name: regcred
  namespace: default
spec:
  encryptedData:
    .dockerconfigjson: AgBy3i4OJSWK+PiTySYZZA9rO43cGDEqAgBy3i4OJSWK
`
  // Refuses regcred and echoes its input to stderr, as kubeseal reporting a
  // bad input can, and seals every other secret.
  useKubesealStandIn(`input="$(cat)"
case "$input" in
  *'"name":"regcred"'*) printf '%s\\n' "$input" >&2; exit 1 ;;
esac
${fakeSealedSecret}`)

  test("fails, names the sealed file it did not update and leaves that file as it was.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, env)
    const sealedPath = `infrastructure/${env}/secrets/regcred-sealed.yaml`
    tree.write(sealedPath, oldSealed)

    await expect(secretsSealGenerator(tree, { env })).rejects.toThrow(
      "kubeseal could not seal regcred: exit status 1\ninfrastructure/production/secrets/regcred-sealed.yaml was not updated, and the generator stopped without changing any file.",
    )
    expect(tree.read(sealedPath)?.toString()).toBe(oldSealed)
  })
})

// Intent: a regcred missing its server, username or password is refused, as
// `kubectl create secret docker-registry` refused it, and nothing is written.
describe("secrets-seal generator with a registry credential field missing", () => {
  useKubesealStandIn(`cat >/dev/null\n${fakeSealedSecret}`)
  afterEach(() => mockBlank.clear())

  test.each(["server", "username", "password"])(
    "writes no regcred when the %s is blank.",
    async (field) => {
      mockBlank.add(`regcred/${field}`)
      const env = "production"
      const tree = createTreeWithEmptyWorkspace()
      writeIssuersKustomization(tree, env)

      await expect(secretsSealGenerator(tree, { env })).rejects.toThrow(
        `regcred/${field} is blank`,
      )
      expect(
        tree.exists(`infrastructure/${env}/secrets/regcred-sealed.yaml`),
      ).toBe(false)
    },
  )
})

// Runs the real kubeseal with the repo's public sealing keys and dummy values,
// with no kubeconfig, as on a fresh machine. Skipped where it is not installed.
const describeWithBinaries = hasBinary("kubeseal") ? describe : describe.skip

describeWithBinaries("secrets-seal generator without a kubeconfig", () => {
  let consoleError: jest.SpyInstance

  beforeEach(() => {
    consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleError.mockRestore()
  })

  test.each(["production"])(
    "seals every secret into the default namespace for %s.",
    async (env) => {
      const tree = createTreeWithEmptyWorkspace()
      tree.write(
        `infrastructure/${env}/tailscale-operator/kustomization.yaml`,
        "resources:\n  - ../../base/tailscale-operator\n",
      )
      writeIssuersKustomization(tree, env)
      await secretsSealGenerator(tree, { env })

      expect(consoleError).not.toHaveBeenCalled()
      for (const secret of ["dummy-app", "regcred"]) {
        const sealed = tree
          .read(`infrastructure/${env}/secrets/${secret}-sealed.yaml`)
          ?.toString()
        expect(sealed).toBeDefined()
        expect(sealed).toMatch(/^kind: SealedSecret$/m)
        expect(sealed).toMatch(new RegExp(`^  name: ${secret}$`, "m"))
        // Once under metadata and once under spec.template.metadata.
        expect(sealed?.match(/^ {2,6}namespace: default$/gm)).toHaveLength(2)
        expect(sealed).not.toContain("dummy-value-of-")
      }
    },
  )

  test("seals a secret for another namespace next to the Kustomization that creates it.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    const kustomizationPath = `infrastructure/${env}/tailscale-operator/kustomization.yaml`
    tree.write(
      kustomizationPath,
      `# A comment.
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base/tailscale-operator
`,
    )
    writeIssuersKustomization(tree, env)
    await secretsSealGenerator(tree, { env })
    // A second run must not list the sealed file twice.
    await secretsSealGenerator(tree, { env })

    expect(consoleError).not.toHaveBeenCalled()
    const sealed = tree
      .read(
        `infrastructure/${env}/tailscale-operator/tailscale-operator-oauth-sealed.yaml`,
      )
      ?.toString()
    expect(sealed).toMatch(/^kind: SealedSecret$/m)
    expect(sealed).toMatch(/^ {2}name: tailscale-operator-oauth$/m)
    expect(sealed?.match(/^ {2,6}namespace: tailscale$/gm)).toHaveLength(2)
    expect(sealed).toMatch(/^ {4}client-id: /m)
    expect(sealed).toMatch(/^ {4}client-secret: /m)
    expect(tree.read(kustomizationPath)?.toString()).toEqual(`# A comment.
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - ../../base/tailscale-operator
  - tailscale-operator-oauth-sealed.yaml
`)

    // The shared secrets directory must not apply a secret whose namespace is
    // created by another Kustomization.
    expect(
      tree.exists(
        `infrastructure/${env}/secrets/tailscale-operator-oauth-sealed.yaml`,
      ),
    ).toBe(false)
    expect(
      tree.read(`infrastructure/${env}/secrets/kustomization.yaml`)?.toString(),
    ).not.toContain("tailscale-operator-oauth")
  })

  test("seals the Cloudflare DNS token into the cert-manager namespace next to the issuers.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    const kustomizationPath = `infrastructure/${env}/cert-manager-issuers/kustomization.yaml`
    writeIssuersKustomization(tree, env)
    tree.write(
      `infrastructure/${env}/tailscale-operator/kustomization.yaml`,
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    await secretsSealGenerator(tree, { env })

    expect(consoleError).not.toHaveBeenCalled()
    const sealed = tree
      .read(
        `infrastructure/${env}/cert-manager-issuers/cloudflare-dns-sealed.yaml`,
      )
      ?.toString()
    expect(sealed).toMatch(/^kind: SealedSecret$/m)
    expect(sealed).toMatch(/^ {2}name: cloudflare-dns$/m)
    expect(sealed?.match(/^ {2,6}namespace: cert-manager$/gm)).toHaveLength(2)
    expect(sealed).toMatch(/^ {4}api-token: /m)
    expect(tree.read(kustomizationPath)?.toString()).toContain(
      "  - cloudflare-dns-sealed.yaml",
    )
    expect(
      tree.exists(`infrastructure/${env}/secrets/cloudflare-dns-sealed.yaml`),
    ).toBe(false)
  })

  test("seals the TrueNAS CSI API key into the truenas-csi namespace next to the driver.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    const kustomizationPath = `infrastructure/${env}/truenas-csi/kustomization.yaml`
    writeIssuersKustomization(tree, env)
    tree.write(
      `infrastructure/${env}/tailscale-operator/kustomization.yaml`,
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    await secretsSealGenerator(tree, { env })

    expect(consoleError).not.toHaveBeenCalled()
    const sealed = tree
      .read(`infrastructure/${env}/truenas-csi/truenas-sealed.yaml`)
      ?.toString()
    expect(sealed).toMatch(/^kind: SealedSecret$/m)
    expect(sealed).toMatch(/^ {2}name: truenas$/m)
    expect(sealed?.match(/^ {2,6}namespace: truenas-csi$/gm)).toHaveLength(2)
    expect(sealed).toMatch(/^ {4}csi-api-key: /m)
    expect(tree.read(kustomizationPath)?.toString()).toContain(
      "  - truenas-sealed.yaml",
    )
    expect(
      tree.exists(`infrastructure/${env}/secrets/truenas-sealed.yaml`),
    ).toBe(false)
  })

  test("seals the Velero credentials, bucket settings and repository password into the velero namespace.", async () => {
    const env = "production"
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, env)
    tree.write(
      `infrastructure/${env}/tailscale-operator/kustomization.yaml`,
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    await secretsSealGenerator(tree, { env })

    expect(consoleError).not.toHaveBeenCalled()
    const sealed = tree
      .read(`infrastructure/${env}/velero/velero-sealed.yaml`)
      ?.toString()
    expect(sealed).toMatch(/^kind: SealedSecret$/m)
    expect(sealed).toMatch(/^ {2}name: velero$/m)
    expect(sealed?.match(/^ {2,6}namespace: velero$/gm)).toHaveLength(2)
    for (const key of [
      "bucket",
      "s3-url",
      "region",
      "key-id",
      "application-key",
      "cloud",
    ]) {
      expect(sealed).toMatch(new RegExp(`^ {4}${key}: `, "m"))
    }

    const repo = tree
      .read(`infrastructure/${env}/velero/velero-repo-credentials-sealed.yaml`)
      ?.toString()
    expect(repo).toMatch(/^ {2}name: velero-repo-credentials$/m)
    expect(repo).toMatch(/^ {4}repository-password: /m)

    const kustomization = tree
      .read(`infrastructure/${env}/velero/kustomization.yaml`)
      ?.toString()
    expect(kustomization).toContain("  - velero-sealed.yaml")
    expect(kustomization).toContain("  - velero-repo-credentials-sealed.yaml")
    expect(
      tree.exists(`infrastructure/${env}/secrets/velero-sealed.yaml`),
    ).toBe(false)
  })
})
