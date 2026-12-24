import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
import { spawnSync } from "node:child_process"
import { createPublicKey, generateKeyPairSync } from "node:crypto"
import { Tree } from "@nx/devkit"
import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { uniq } from "lodash"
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
import { SecretsGeneratorSchema } from "../schema"
import { cleanGithubAppPrivateKey, secretsSealGenerator } from "../secrets-seal"

// Fields a test blanks in the fake vault.
const mockBlank = new Set<string>()
// Fields a test removes from the fake vault, which `op read` reports as an error.
const mockMissing = new Set<string>()
// Values a test puts in the fake vault in place of the dummy ones.
const mockValues = new Map<string, string>()
// The generator parses the App key before sealing it, so the fake vault holds a
// real one. The fixtures are throwaway RSA keys made for these tests, which
// belong to no App: three in the PKCS#1 form GitHub downloads and one in the
// PKCS#8 form `openssl pkey` converts a key to. Each fingerprint is the base64
// SHA-256 of the public key's DER, worked out once with
// `openssl pkey -in <file> -pubout -outform DER | openssl dgst -sha256 -binary`.
const appKeyFixture = (name: string, fingerprint: string) => ({
  privateKey: readFileSync(
    path.join(__dirname, "fixtures", `github-app-${name}.pem`),
    "utf8",
  ),
  fingerprint: `SHA256:${fingerprint}`,
})
const appKeys = [
  appKeyFixture(
    "rsa-1024-pkcs1",
    "C8RFMQ7QEWkASB3fh/ArYaE43g3shbFjOE478tZmyPg=",
  ),
  appKeyFixture(
    "rsa-2048-pkcs1",
    "hSFgWh0+DYyaOvyxbH7eEmrz1K4L632aCBtEV5mNlQc=",
  ),
  appKeyFixture(
    "rsa-3072-pkcs1",
    "QnxQ7QmYmzBPDRzlJYOEpRjZcKj+uaSY0BytYJz7uWA=",
  ),
  appKeyFixture(
    "rsa-2048-pkcs8",
    "qxA1nQX5N+mGGhKQYZQf96u93UTeyevDtZaq+13+HS0=",
  ),
]
const mockAppKey = appKeys[1]
// Fields whose shape the generator checks hold values of the shape GitHub and
// Backblaze give out; every other field holds a dummy value.
const mockShapedValues: Record<string, string> = {
  "arc-github-app/github_app_id": "1047213",
  "arc-github-app/github_app_installation_id": "58201946",
  "arc-github-app/github_app_private_key": mockAppKey.privateKey,
  "velero/s3-url": "https://s3.us-west-000.backblazeb2.com",
}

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
    "arc-github-app/github_app_id",
    "arc-github-app/github_app_installation_id",
    "arc-github-app/github_app_private_key",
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
      get: async (name: string) => {
        if (mockMissing.has(name)) {
          throw new Error(`"${name}" isn't a field in the item`)
        }
        if (mockValues.has(name)) {
          return mockValues.get(name)
        }
        return mockBlank.has(name)
          ? ""
          : (mockShapedValues[name] ??
              `dummy-value-of-${name.replace("/", "-")}`)
      },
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
  if (env === "ci") {
    tree.write(
      `infrastructure/${env}/arc/kustomization.yaml`,
      "resources:\n  - ../../base/arc\n",
    )
  }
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

// Every run that seals the App prints its key's fingerprint.
let consoleInfo: jest.SpyInstance
beforeEach(() => {
  consoleInfo = jest.spyOn(console, "info").mockImplementation(() => undefined)
})
afterEach(() => consoleInfo.mockRestore())

// mulberry32, a small seeded generator, so a property test makes the same cases
// on every run.
const seededRandom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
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

// Intent (a bug fix): the owner password rotation seals the control4-licenses
// Secret alone, after it has written the new password to 1Password, so an item
// elsewhere in the vault, such as the runner App's, cannot stop it and leave
// the vault and the deployed password apart. Asked for one Secret, the
// generator reads only that Secret's fields and changes no other file.
// The rule: asked to seal one Secret by its name, the generator reads only that
// Secret's 1Password fields and changes only that Secret's sealed file and, when
// that file is not an entry of the top-level resources list yet, its directory's
// kustomization.yaml. A list that is missing, is not valid YAML, has no
// resources list, or has one that is not a list of file names one per line stops
// it before it writes any file. A name that no field is sealed into, the empty
// name included, stops it before anything is read.
//
// A bounded check: each of six Secrets, chosen for a shared and a dedicated
// directory, a directory holding two Secrets and a Secret with a manifest of its
// own, in each of the states of its directory's list below, and nine names no
// field is sealed into. Each case records every field read and every file
// written, so a read or write of another Secret fails it.
describe("secrets-seal generator asked to seal one Secret", () => {
  useKubesealStandIn(`cat >/dev/null\n${fakeSealedSecret}`)
  let get: jest.SpyInstance
  beforeEach(() => {
    get = jest.spyOn(sealedOnePasswordConfiguration, "get")
  })
  afterEach(() => get.mockRestore())

  const production = "infrastructure/production"
  const sealedOutput = "apiVersion: bitnami.com/v1alpha1\nkind: SealedSecret\n"
  // Each Secret's fields in the fake vault and its directory, typed from the
  // fake vault above and SECRET_TARGETS.
  const targets: Record<string, { fields: string[]; directory: string }> = {
    "dummy-app": {
      fields: ["dummy-app/token", "dummy-app/other"],
      directory: "secrets",
    },
    regcred: {
      fields: [
        "regcred/email",
        "regcred/password",
        "regcred/server",
        "regcred/username",
      ],
      directory: "secrets",
    },
    velero: {
      fields: [
        "velero/bucket",
        "velero/s3-url",
        "velero/region",
        "velero/key-id",
        "velero/application-key",
      ],
      directory: "velero",
    },
    "velero-repo-credentials": {
      fields: ["velero-repo-credentials/repository-password"],
      directory: "velero",
    },
    "cloudflare-dns": {
      fields: ["cloudflare-dns/api-token"],
      directory: "cert-manager-issuers",
    },
  }
  const lists: Record<string, string> = {
    secrets: "resources:\n  - dummy-app-sealed.yaml\n  - regcred-sealed.yaml\n",
    velero:
      "resources:\n  - ../../base/velero\n  - velero-sealed.yaml\n  - velero-repo-credentials-sealed.yaml\n",
    "cert-manager-issuers":
      "resources:\n  - cluster-issuers.yaml\n  - cloudflare-dns-sealed.yaml\n",
  }
  const listOf = (directory: string) =>
    `${production}/${directory}/kustomization.yaml`
  const sealedOf = (name: string) =>
    `${production}/${targets[name].directory}/${name}-sealed.yaml`
  const lineOf = (name: string) => `  - ${name}-sealed.yaml\n`
  const unlisted = (name: string) =>
    lists[targets[name].directory].replace(lineOf(name), "")

  // The target's list in each state a case names, made from its directory's
  // list as it is in production, and what sealing the target does with it: the
  // list it then holds, or the message that stops the run.
  const states: Record<
    string,
    (name: string) => { list?: string; listed?: string; thrown?: string }
  > = {
    "listing it": (name) => ({ list: lists[targets[name].directory] }),
    "not listing it": (name) => ({
      list: unlisted(name),
      listed: `${unlisted(name)}${lineOf(name)}`,
    }),
    // A list under another key is not a resources entry, so the sealed file is
    // still added to resources, and the other list is kept as it was.
    "naming it only under another key": (name) => ({
      list: `${unlisted(name)}components:\n${lineOf(name)}`,
      listed: `${unlisted(name)}${lineOf(name)}components:\n${lineOf(name)}`,
    }),
    missing: (name) => ({
      thrown: `${listOf(targets[name].directory)} does not exist, so ${name}-sealed.yaml cannot be added to it.`,
    }),
    "not valid YAML": (name) => ({
      list: `${unlisted(name)}  - "${name}-sealed.yaml\n`,
      thrown: `${listOf(targets[name].directory)} is not valid YAML.`,
    }),
    "with no resources key": (name) => ({
      list: "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n",
      thrown: `${listOf(targets[name].directory)} has no resources list.`,
    }),
    "with its entries written without dashes": (name) => ({
      list: lists[targets[name].directory].replace(/^ {2}- (.*)$/gm, "  $1:"),
      thrown: `${listOf(targets[name].directory)} has a resources key that is not a list with one entry per line.`,
    }),
    "in brackets": (name) => ({
      list: `resources: [${unlisted(name)
        .split("\n")
        .filter((line) => line.startsWith("  - "))
        .map((line) => line.slice(4))
        .join(", ")}]\n`,
      thrown: `${listOf(targets[name].directory)} has a resources key that is not a list with one entry per line.`,
    }),
    "with a patch among its entries": (name) => ({
      list: `${unlisted(name)}  - path: replicas-patch.yaml\n`,
      thrown: `${listOf(targets[name].directory)} has a resources entry that is not a file name on one line.`,
    }),
    // A folded scalar's value is one file name, but the entry takes two lines.
    "with its last entry folded onto the next line, then another key": (
      name,
    ) => ({
      list: `${unlisted(name).replace(/ {2}- (.*)\n$/, "  - >-\n    $1\n")}components:\n  - ../../components/extra\n`,
      thrown: `${listOf(targets[name].directory)} has a resources entry that is not a file name on one line.`,
    }),
  }

  // Every Secret sealed earlier and listed, with the target's list in the state
  // the case names.
  const workspace = (name: string, state: string) => {
    const tree = createTreeWithEmptyWorkspace()
    for (const [directory, content] of Object.entries(lists)) {
      tree.write(listOf(directory), content)
    }
    for (const other of Object.keys(targets)) {
      tree.write(sealedOf(other), `the earlier ${other} seal\n`)
    }
    if (name in targets) {
      const path = listOf(targets[name].directory)
      const { list } = states[state](name)
      if (list === undefined) {
        tree.delete(path)
      } else {
        tree.write(path, list)
      }
    }
    return tree
  }
  const files = (tree: Tree) =>
    Object.fromEntries(
      tree
        .listChanges()
        .map((change) => [change.path, change.content?.toString()]),
    )
  const sealOne = async (name: string, list: string) => {
    const tree = workspace(name, list)
    const before = files(tree)
    let thrown: string | undefined
    try {
      await secretsSealGenerator(tree, { env: "production", secret: name })
    } catch (error) {
      thrown = (error as Error).message
    }
    return {
      before,
      after: files(tree),
      reads: get.mock.calls.map(([field]) => field),
      thrown,
    }
  }

  const cases = Object.keys(targets).flatMap((name) =>
    Object.keys(states).map((state) => [name, state] as const),
  )
  test.each(cases)(
    "%s with its directory's list %s reads and writes only that Secret.",
    async (name, state) => {
      const { before, after, reads, thrown } = await sealOne(name, state)
      const { listed, thrown: message } = states[state](name)
      expect(reads).toEqual(targets[name].fields)
      expect({ thrown, after }).toEqual(
        message === undefined
          ? {
              thrown: undefined,
              after: {
                ...before,
                [sealedOf(name)]: sealedOutput,
                ...(listed === undefined
                  ? {}
                  : { [listOf(targets[name].directory)]: listed }),
              },
            }
          : { thrown: message, after: before },
      )
    },
  )

  test.each([
    ["", "--secret needs the name of the Secret to seal."],
    ...[
      "dummy",
      "dummy-app/token",
      "Dummy-App",
      " dummy-app",
      "dummy-app ",
      "velero-repo",
      "secrets",
      "arc",
    ].map((name) => [
      name,
      `No 1Password field is sealed into a Secret named ${name}.`,
    ]),
  ])(
    "the name %j reads nothing, changes nothing and stops the run.",
    async (name, message) => {
      const { before, after, reads, thrown } = await sealOne(name, "listing it")
      expect({ reads, after, thrown }).toEqual({
        reads: [],
        after: before,
        thrown: message,
      })
    },
  )
})

// Intent: an unusable list stops only a seal of that one Secret, as the bounded
// check above shows. A seal of every Secret still writes each sealed file, and
// a dedicated directory's list it cannot add to is logged and left as it was,
// so one directory's list keeps no other Secret from being sealed.
describe("secrets-seal generator sealing every Secret with a dedicated directory's list it cannot add to", () => {
  useKubesealStandIn(`cat >/dev/null\n${fakeSealedSecret}`)
  let consoleError: jest.SpyInstance
  beforeEach(() => {
    consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined)
  })
  afterEach(() => consoleError.mockRestore())

  const env = "production"
  const targetList = `infrastructure/${env}/tailscale-operator/kustomization.yaml`
  const targetSealed = `infrastructure/${env}/tailscale-operator/tailscale-operator-oauth-sealed.yaml`

  test.each([
    {
      state: "missing",
      list: undefined,
      message: `${targetList} does not exist, so tailscale-operator-oauth-sealed.yaml cannot be added to it.`,
    },
    {
      state: "with no resources key",
      list: "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n",
      message: `${targetList} has no resources list.`,
    },
  ])(
    "writes the tailscale-operator-oauth seal with the tailscale list $state, logs the list's error and leaves the list as it was.",
    async ({ list, message }) => {
      const tree = createTreeWithEmptyWorkspace()
      writeIssuersKustomization(tree, env)
      if (list === undefined) {
        tree.delete(targetList)
      } else {
        tree.write(targetList, list)
      }
      tree.write(targetSealed, "the earlier tailscale-operator-oauth seal\n")

      await secretsSealGenerator(tree, { env })

      expect(tree.read(targetSealed)?.toString()).toBe(
        "apiVersion: bitnami.com/v1alpha1\nkind: SealedSecret\n",
      )
      expect(tree.read(targetList)?.toString()).toBe(list)
      expect(consoleError.mock.calls).toEqual([
        [
          "Error creating secret for tailscale-operator-oauth:",
          new Error(message),
        ],
      ])
    },
  )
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

// A GitHub App field that cannot be read, is blank once its escaped
// newlines are read, holds an installation ID the controller cannot parse as a
// positive 64-bit integer, or holds a private key that cannot be read as an RSA
// private key, stops the run. A working runner Secret is then never replaced by
// one with a blank field, an ID the controller refuses or a key the listener
// cannot read, and a run that sealed nothing does not exit as if it had. These
// checks cannot tell whether a readable RSA key is one of the App's.
describe("secrets-seal generator with a GitHub App field it cannot use", () => {
  useKubesealStandIn(`cat >/dev/null\n${fakeSealedSecret}`)
  afterEach(() => {
    mockMissing.clear()
    mockValues.clear()
  })

  const arcSealed = "infrastructure/ci/arc/arc-github-app-sealed.yaml"
  const workspace = () => {
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, "ci")
    tree.write(
      "infrastructure/ci/tailscale-operator/kustomization.yaml",
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    return tree
  }

  test.each([
    ["github_app_id", ""],
    ["github_app_installation_id", " "],
    ["github_app_private_key", "\\n\\n"],
  ])("writes no App seal when %s is %j.", async (field, value) => {
    mockValues.set(`arc-github-app/${field}`, value)
    const tree = workspace()

    await expect(secretsSealGenerator(tree, { env: "ci" })).rejects.toThrow(
      `arc-github-app/${field} is blank`,
    )
    expect(tree.exists(arcSealed)).toBe(false)
  })

  test.each([
    ["0"],
    ["-58201946"],
    ["58201946a"],
    ["5.8e7"],
    ["9223372036854775808"],
  ])(
    "writes no App seal when github_app_installation_id is %j.",
    async (value) => {
      mockValues.set("arc-github-app/github_app_installation_id", value)
      const tree = workspace()

      const thrown = await secretsSealGenerator(tree, {
        env: "ci",
      }).catch((error: Error) => error.message)
      expect(thrown).toBe(
        "arc-github-app/github_app_installation_id is not a whole number from 1 to 9223372036854775807.",
      )
      expect(tree.exists(arcSealed)).toBe(false)
    },
  )

  test.each([
    [
      "cut short",
      mockAppKey.privateKey.slice(0, 400) + mockAppKey.privateKey.slice(-200),
      "could not be read as an RSA private key.",
    ],
    [
      "a public key",
      createPublicKey(mockAppKey.privateKey)
        .export({ type: "spki", format: "pem" })
        .toString(),
      "could not be read as an RSA private key.",
    ],
    [
      "an EC key",
      generateKeyPairSync("ec", {
        namedCurve: "P-256",
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey,
      "could not be read as an RSA private key.",
    ],
    ["the key file's name", "private-key.pem", "is not a PEM private key."],
  ])(
    "writes no App seal when the private key is %s, and keeps the key out of the error.",
    async (_, value, reason) => {
      mockValues.set("arc-github-app/github_app_private_key", value)
      const tree = workspace()

      const thrown = await secretsSealGenerator(tree, {
        env: "ci",
      }).catch((error: Error) => error.message)
      expect(thrown).toBe(`arc-github-app/github_app_private_key ${reason}`)
      expect(tree.exists(arcSealed)).toBe(false)
    },
  )

  test("stops when an App field cannot be read from 1Password.", async () => {
    mockMissing.add("arc-github-app/github_app_private_key")
    const tree = workspace()

    await expect(secretsSealGenerator(tree, { env: "ci" })).rejects.toThrow(
      `"arc-github-app/github_app_private_key" isn't a field in the item`,
    )
    expect(tree.exists(arcSealed)).toBe(false)
  })
})

// 1Password can return the App key on one line, with a space for each line break, and the
// listener cannot read a key like that. The generator seals the key as GitHub
// gave it out, and prints only its public fingerprint, which GitHub lists
// beside the App's keys. The controller uses both IDs as they are, so an ID
// pasted with a space or line break around it is sealed without them.
describe("secrets-seal generator with the GitHub App fields as 1Password gives them back", () => {
  let capture: string
  // Keeps the App's Secret as kubeseal was handed it.
  useKubesealStandIn(`input="$(cat)"
case "$input" in
  *'"name":"arc-github-app"'*) printf '%s' "$input" >"$SEAL_CAPTURE" ;;
esac
${fakeSealedSecret}`)

  beforeEach(() => {
    capture = path.join(mkdtempSync(path.join(tmpdir(), "seal-")), "arc.json")
    process.env.SEAL_CAPTURE = capture
  })

  afterEach(() => {
    delete process.env.SEAL_CAPTURE
    rmSync(path.dirname(capture), { recursive: true, force: true })
    mockValues.clear()
  })

  // Runs a seal with the given App fields in the fake vault. Gives back the
  // error the run stopped with and the App Secret's values as kubeseal was
  // handed them, each read on its own, so either can be missing.
  const runSeal = async (fields: Record<string, string>) => {
    for (const [field, value] of Object.entries(fields)) {
      mockValues.set(`arc-github-app/${field}`, value)
    }
    rmSync(capture, { force: true })
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, "ci")
    tree.write(
      "infrastructure/ci/tailscale-operator/kustomization.yaml",
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    const thrown = await secretsSealGenerator(tree, {
      env: "ci",
    }).then(
      () => undefined,
      (error: Error) => error.message,
    )
    const handed: Record<string, string> | undefined = existsSync(capture)
      ? Object.fromEntries(
          Object.entries(
            JSON.parse(readFileSync(capture, "utf8")).data as Record<
              string,
              string
            >,
          ).map(([key, value]) => [
            key,
            Buffer.from(value, "base64").toString(),
          ]),
        )
      : undefined
    return { thrown, handed }
  }

  // Seals with the given App fields and returns the App Secret's values as
  // kubeseal was handed them.
  const sealApp = async (fields: Record<string, string>) => {
    const { thrown, handed } = await runSeal(fields)
    expect(thrown).toBeUndefined()
    return handed ?? {}
  }

  test.each([
    ["as the downloaded file", mockAppKey.privateKey],
    [
      "on one line, with a space for each line break",
      mockAppKey.privateKey.trim().replace(/\n/g, " "),
    ],
    [
      "with each line break written as \\n",
      mockAppKey.privateKey.replace(/\n/g, "\\n"),
    ],
  ])(
    "seals the key GitHub gave out when 1Password holds it %s.",
    async (_, value) => {
      const sealed = await sealApp({ github_app_private_key: value })
      expect(sealed.github_app_private_key).toBe(mockAppKey.privateKey)
    },
  )

  test("seals both IDs without the whitespace pasted around them.", async () => {
    const sealed = await sealApp({
      github_app_id: " 1047213\n",
      github_app_installation_id: "58201946 ",
    })

    expect(sealed.github_app_id).toBe("1047213")
    expect(sealed.github_app_installation_id).toBe("58201946")
  })

  test("prints the key's public fingerprint and nothing of the private key.", async () => {
    await sealApp({
      github_app_private_key: mockAppKey.privateKey.trim().replace(/\n/g, " "),
    })

    expect(consoleInfo).toHaveBeenCalledWith(
      `Sealing arc-github-app with the App key ${mockAppKey.fingerprint}.`,
    )
    const body = mockAppKey.privateKey.split("\n")[1]
    expect(consoleInfo.mock.calls.flat().join("\n")).not.toContain(body)
  })

  // The rule: the controller reads the installation ID with Go's
  // strconv.ParseInt(value, 10, 64) and needs it above 0, so kubeseal is handed
  // an installation ID exactly when, without the whitespace or written \n around
  // it, it is only the digits 0-9 and its value is from 1 to 2^63 - 1, and every
  // other ID stops the run. A bounded check: the real generator runs on every
  // case below, what kubeseal was handed is read apart from the error, and the
  // expected answer is worked out from the rule by hand.
  test("seals an installation ID exactly when it is a whole number from 1 to 2^63 - 1, in every bounded case.", async () => {
    const maxId = "9223372036854775807"
    const blanks = [" ", "\n", "\\n"]
    // The pieces each case is made of; the answer is worked out on the pieces,
    // so a written \n is one piece and never a backslash beside an n.
    const pieces = ["0", "1", "9", "-", "+", ".", "e", ...blanks]
    const cases: string[][] = [[]]
    for (const first of pieces) {
      cases.push([first])
      for (const second of pieces) {
        cases.push([first, second])
      }
    }
    for (const value of ["0", "1", "2", "9223372036854775806", maxId]) {
      cases.push([value])
    }
    for (const value of ["1", maxId, "9223372036854775808"]) {
      for (const zeros of ["", "0"]) {
        for (const before of ["", " ", "\\n"]) {
          for (const after of ["", "\n", "\\n"]) {
            cases.push([before, zeros, value, after].filter(Boolean))
          }
        }
      }
    }

    const expectedSeal = (parts: string[]) => {
      let start = 0
      let end = parts.length
      while (start < end && blanks.includes(parts[start])) start++
      while (end > start && blanks.includes(parts[end - 1])) end--
      const id = parts.slice(start, end).join("")
      if (id === "" || [...id].some((c) => !"0123456789".includes(c))) {
        return undefined
      }
      const digits = id.replace(/^0+/, "")
      const inRange =
        digits !== "" &&
        (digits.length < maxId.length ||
          (digits.length === maxId.length && digits <= maxId))
      return inRange ? id : undefined
    }

    const results: { value: string; handed?: string; thrown?: string }[] = []
    for (const parts of cases) {
      const value = parts.join("")
      const { thrown, handed } = await runSeal({
        github_app_installation_id: value,
      })
      results.push({
        value,
        handed: handed?.github_app_installation_id,
        thrown,
      })
    }

    expect(results).toEqual(
      cases.map((parts) => {
        const handed = expectedSeal(parts)
        return {
          value: parts.join(""),
          handed,
          thrown: handed
            ? undefined
            : `arc-github-app/github_app_installation_id ${
                parts.every((part) => blanks.includes(part))
                  ? "is blank"
                  : `is not a whole number from 1 to ${maxId}.`
              }`,
        }
      }),
    )
  }, 60_000)
})

// The rule: whatever 1Password or a paste does to the line breaks of a GitHub
// App key, the generator seals exactly the key GitHub gave out, with that key's
// fingerprint. 1Password gave the real key back on one line. A property test
// with a fixed seed over the fixed fixture keys, so a failing case can be made
// again: each case takes one of the keys and puts one of these forms in place of
// each line break and at each end.
describe("cleanGithubAppPrivateKey with a key whose line breaks 1Password changed", () => {
  const lineBreaks = ["\n", " ", "\\n", "\r\n", "  "]
  const ends = ["", " ", "\n", "\\n", "\r\n"]

  test("gives back the key GitHub gave out and its fingerprint in 300 cases from seed 6123.", () => {
    const random = seededRandom(6123)
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]
    const cases = Array.from({ length: 300 }, () => {
      const key = pick(appKeys)
      const value =
        pick(ends) +
        key.privateKey
          .trimEnd()
          .split("\n")
          .map((line, n) => (n === 0 ? line : pick(lineBreaks) + line))
          .join("") +
        pick(ends)
      return { key, value }
    })

    expect(
      cases.map(({ value }) => {
        // A refused key becomes its error, so a failure shows the case with it.
        try {
          return { value, ...cleanGithubAppPrivateKey(value) }
        } catch (error) {
          return { value, thrown: (error as Error).message }
        }
      }),
    ).toEqual(
      cases.map(({ key, value }) => ({
        value,
        key: key.privateKey,
        fingerprint: key.fingerprint,
      })),
    )
  })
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

// HOO-706: production must never read the runner App, and CI must read only it.
describe("sealing environment isolation", () => {
  useKubesealStandIn(`cat >/dev/null\n${fakeSealedSecret}`)

  test.each([
    ["production", "arc-github-app"],
    ["ci", "regcred"],
    ["ci", "dummy-app"],
    ["ci", "velero"],
    ["ci", "tailscale-operator-oauth"],
    ["ci", "cloudflare-dns"],
    ["ci", "truenas"],
    ["ci", "velero-repo-credentials"],
  ])("refuses %s sealing of %s before reading a field", async (env, secret) => {
    const tree = createTreeWithEmptyWorkspace()
    const before = tree.listChanges()
    const get = jest.spyOn(sealedOnePasswordConfiguration, "get")
    try {
      await expect(secretsSealGenerator(tree, { env, secret })).rejects.toThrow(
        `No 1Password field is sealed into a Secret named ${secret}.`,
      )
      expect(get).not.toHaveBeenCalled()
      expect(tree.listChanges()).toEqual(before)
    } finally {
      get.mockRestore()
    }
  })

  test("production's all-secrets run does not read or write the App", async () => {
    const tree = createTreeWithEmptyWorkspace()
    writeIssuersKustomization(tree, "production")
    tree.write(
      "infrastructure/production/tailscale-operator/kustomization.yaml",
      "resources:\n  - ../../base/tailscale-operator\n",
    )
    const get = jest.spyOn(sealedOnePasswordConfiguration, "get")
    try {
      await secretsSealGenerator(tree, { env: "production" })
      for (const name of [
        "arc-github-app/github_app_id",
        "arc-github-app/github_app_installation_id",
        "arc-github-app/github_app_private_key",
      ]) {
        expect(get.mock.calls.map(([field]) => field)).not.toContain(name)
      }
      expect(
        tree.exists("infrastructure/production/arc/arc-github-app-sealed.yaml"),
      ).toBe(false)
    } finally {
      get.mockRestore()
    }
  })

  test("CI's all-secrets run reads only the three App fields and lists its seal", async () => {
    const tree = createTreeWithEmptyWorkspace()
    tree.write(
      "infrastructure/ci/arc/kustomization.yaml",
      "resources:\n  - ../../base/arc\n",
    )
    const get = jest.spyOn(sealedOnePasswordConfiguration, "get")
    try {
      await secretsSealGenerator(tree, { env: "ci" })
      expect(get.mock.calls.map(([name]) => name)).toEqual([
        "arc-github-app/github_app_id",
        "arc-github-app/github_app_installation_id",
        "arc-github-app/github_app_private_key",
      ])
      expect(
        tree.read("infrastructure/ci/arc/kustomization.yaml")?.toString(),
      ).toEqual(
        "resources:\n  - ../../base/arc\n  - arc-github-app-sealed.yaml\n",
      )
      expect(
        tree.exists("infrastructure/ci/arc/arc-github-app-sealed.yaml"),
      ).toBe(true)
      expect(tree.exists("infrastructure/ci/secrets/kustomization.yaml")).toBe(
        false,
      )
    } finally {
      get.mockRestore()
    }
  })

  test.each([undefined, "arc-github-app"])(
    "CI sealing fails without an App kustomization for target %s",
    async (secret) => {
      const tree = createTreeWithEmptyWorkspace()
      await expect(
        secretsSealGenerator(tree, { env: "ci", secret }),
      ).rejects.toThrow(
        "infrastructure/ci/arc/kustomization.yaml does not exist",
      )
      expect(
        tree.exists("infrastructure/ci/arc/arc-github-app-sealed.yaml"),
      ).toBe(false)
      expect(tree.exists("infrastructure/ci/secrets/kustomization.yaml")).toBe(
        false,
      )
    },
  )

  test("rejects an unknown environment before reading any field", async () => {
    const tree = createTreeWithEmptyWorkspace()
    const before = tree.listChanges()
    const get = jest.spyOn(sealedOnePasswordConfiguration, "get")
    try {
      await expect(
        secretsSealGenerator(tree, { env: "staging" }),
      ).rejects.toThrow("Unknown sealing environment: staging.")
      expect(get).not.toHaveBeenCalled()
      expect(tree.listChanges()).toEqual(before)
    } finally {
      get.mockRestore()
    }
  })
})
