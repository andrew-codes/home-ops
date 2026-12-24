import { sealedOnePasswordConfiguration } from "@ha/configuration-1password"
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

// Intent: a run that names one Secret reads only that Secret's registered
// 1Password fields, hands their values to kubeseal on standard input only, and
// writes only that sealed file and its resources entry, so that someone who may
// not see the vault can be given the run.

const env = "production"
const infrastructure = `infrastructure/${env}`

// The directory each Secret is sealed into, as the repository lays them out.
const directoryOf: Record<string, string> = {
  "tailscale-operator-oauth": "tailscale-operator",
  truenas: "truenas-csi",
  "cloudflare-dns": "cert-manager-issuers",
  velero: "velero",
  "velero-repo-credentials": "velero",
}

// The runner App belongs to the CI cluster's seal, which a production run never
// includes; the isolation tests in secrets-seal.test.ts own it.
const secrets = [
  ...new Set(
    sealedOnePasswordConfiguration.getNames().map((name) => name.split("/")[0]),
  ),
].filter((name) => name !== "arc-github-app")

// What the stand-in vault returns for a reference. Each holds "disposable", so a
// plain copy of any value can be searched for.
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

describe("secrets-seal generator naming one Secret", () => {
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

  // The line end lets each run's input be read back on its own.
  const keepInput = `cat >>"$STAND_IN/stdin"
echo >>"$STAND_IN/stdin"`

  // A tree with every directory's kustomization.yaml, each listing one resource
  // that must survive.
  const repository = () => {
    const tree = createTreeWithEmptyWorkspace()
    for (const directory of [
      "secrets",
      "trivy-operator",
      ...Object.values(directoryOf),
    ]) {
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
    bin = mkdtempSync(path.join(tmpdir(), "seal-one-"))
    oldEnv = { ...process.env }
    process.env.STAND_IN = bin
    process.env.PATH = `${bin}:${process.env.PATH}`
    mockReferences.length = 0
    mockValues.clear()
    standIn(
      "kubeseal",
      `printf '%s\\n' "$*" >>"$STAND_IN/args"
${keepInput}
printf 'kind: SealedSecret\\n'`,
    )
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

  type SecretInput = {
    metadata: { name: string }
    data: Record<string, string>
  }

  // What reached kubeseal on standard input, one Secret for each run.
  const sealedInputs = (): SecretInput[] =>
    log("stdin")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

  const decode = (text: string) => Buffer.from(text, "base64").toString()

  // The data as plain text, with a registry config's own base64 login opened.
  const plainData = ({ data }: SecretInput) =>
    Object.values(data)
      .map(decode)
      .flatMap((text) => [
        text,
        ...[...text.matchAll(/"auth":"([^"]+)"/g)].map((m) => decode(m[1])),
      ])
      .join("\n")

  // Neither a value nor any encoded form of it that kubeseal was handed.
  const expectNoValue = (text: string) => {
    const inputs = sealedInputs()
    expect(inputs).not.toEqual([])
    for (const encoded of inputs.flatMap((input) =>
      Object.values(input.data),
    )) {
      expect(text).not.toContain(encoded)
      expect(text).not.toContain(decode(encoded))
    }
    expect(text).not.toContain("disposable")
    // Finds an encoding the generator builds itself, such as a registry login.
    // Nine characters encode without padding, so the text also starts the
    // base64 of anything longer that starts with them.
    expect(text).not.toContain(Buffer.from("disposabl").toString("base64"))
  }

  test("reads the fields of the named Secret, typed from the vault's layout.", async () => {
    await secretsSealGenerator(repository(), { env, secret: "grafana-admin" })

    expect(mockReferences).toEqual([
      "op://home-ops/grafana-admin/admin-password",
      "op://home-ops/grafana-admin/admin",
    ])
  })

  test.each(secrets)(
    "reads and writes only what belongs to %s.",
    async (secret) => {
      // A Secret's fields are on the vault item of its name, so what a run of
      // it must read is that item's share of what a full run reads.
      await secretsSealGenerator(repository(), { env })
      const itemFields = mockReferences.filter((reference) =>
        reference.startsWith(`op://home-ops/${secret}/`),
      )
      expect(itemFields).not.toEqual([])
      mockReferences.length = 0
      rmSync(path.join(bin, "stdin"))
      rmSync(path.join(bin, "args"))
      output.length = 0

      const tree = repository()
      const before = contents(tree)
      const directory = `${infrastructure}/${directoryOf[secret] ?? "secrets"}`

      await secretsSealGenerator(tree, { env, secret })
      // A second run must not list the sealed file twice.
      await secretsSealGenerator(tree, { env, secret })

      expect(mockReferences).toEqual([...itemFields, ...itemFields])
      expect(changes(tree, before)).toEqual(
        [
          `${directory}/kustomization.yaml`,
          `${directory}/${secret}-sealed.yaml`,
          // The registry credential is also sealed for the Trivy namespace.
          ...(secret === "regcred"
            ? [
                `${infrastructure}/trivy-operator/kustomization.yaml`,
                `${infrastructure}/trivy-operator/regcred-sealed.yaml`,
              ]
            : []),
        ].sort(),
      )
      expect(tree.read(`${directory}/kustomization.yaml`)?.toString()).toEqual(
        `resources:\n  - already-here.yaml\n  - ${secret}-sealed.yaml\n`,
      )
      for (const input of sealedInputs()) {
        expect(input.metadata.name).toBe(secret)
        for (const reference of itemFields) {
          expect(plainData(input)).toContain(valueOf(reference))
        }
      }
      expectNoValue(
        [
          log("args"),
          ...output,
          ...tree.listChanges().map((c) => String(c.content)),
        ].join("\n"),
      )
    },
  )

  test.each(secrets)(
    "writes nothing and repeats no value when kubeseal fails for %s.",
    async (secret) => {
      // Echoes its input back, as kubeseal reporting a bad input can.
      standIn(
        "kubeseal",
        `echo "$*" >>"$STAND_IN/args"
${keepInput}
cat "$STAND_IN/stdin" >&2
exit 1`,
      )
      const tree = repository()
      const before = contents(tree)

      const error = await secretsSealGenerator(tree, { env, secret }).catch(
        (e: Error) => e,
      )

      expect(String(error)).toContain(`kubeseal could not seal ${secret}`)
      expect(changes(tree, before)).toEqual([])
      expectNoValue([log("args"), String(error), ...output].join("\n"))
    },
  )

  test("names the field and not the value of an invalid velero URL.", async () => {
    mockValues.set("op://home-ops/velero/s3-url", "disposable.example.com")

    await expect(
      secretsSealGenerator(repository(), { env, secret: "velero" }),
    ).rejects.toThrow(/velero\/s3-url must be a URL(?!.*disposable)/)
  })

  test("fails when the sealed file cannot be listed, so the run does not read as sealed.", async () => {
    await expect(
      secretsSealGenerator(createTreeWithEmptyWorkspace(), {
        env,
        secret: "unpoller",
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
  ])("refuses the unregistered name %j before reading.", async (secret) => {
    const tree = repository()
    const before = contents(tree)

    await expect(secretsSealGenerator(tree, { env, secret })).rejects.toThrow(
      `No registered field belongs to a Secret named`,
    )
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
      await secretsSealGenerator(tree, { env, secret: "velero" })
      const sealed = String(
        tree.read(`${infrastructure}/velero/velero-sealed.yaml`),
      )
      const unseal = (input: string) =>
        spawnSync(real, ["--recovery-unseal", "--recovery-private-key", key], {
          input,
          encoding: "utf8",
        })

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
