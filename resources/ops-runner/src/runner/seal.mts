import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdirSync } from "node:fs"
import path from "node:path"
import type { Config, Recipe } from "./policy.mts"
import { exactKeys } from "./protocol.mts"

const LIMIT = 256 * 1024

export class SealFailure extends Error {}

// Collects a child's standard output. What it writes to standard error is
// dropped, never logged or returned: op and kubeseal can repeat what they read.
export const collect = (
  child: ChildProcessWithoutNullStreams,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000)
    child.stderr.resume()
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > LIMIT) child.kill("SIGKILL")
      else chunks.push(chunk)
    })
    child.stdin.on("error", () => {})
    child.on("error", () => {
      clearTimeout(timer)
      reject(new SealFailure())
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code !== 0 || size > LIMIT) reject(new SealFailure())
      else resolve(Buffer.concat(chunks).toString("utf8"))
    })
  })

// Starts one read of one reference. The token reaches only this child.
export const startRead = (
  config: Config,
  token: string,
  reference: string,
): ChildProcessWithoutNullStreams => {
  const home = path.join(config.runtime, "op")
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const child = spawn(
    config.op,
    ["read", "--no-newline", "--cache=false", reference],
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        OP_CONFIG_DIR: home,
        OP_SERVICE_ACCOUNT_TOKEN: token,
      },
    },
  )
  child.stdin.end()
  return child
}

const CIPHERTEXT = /^[A-Za-z0-9+/]{300,}={0,2}$/

// Accepts exactly a strict-scope SealedSecret of the recipe's name, namespace
// and keys, and writes the result from those checked parts alone, so nothing
// else the sealer printed can reach the requester.
export const sealedManifest = (recipe: Recipe, output: string): string => {
  const { name, namespace } = recipe.secret
  const keys = Object.keys(recipe.references).sort()
  const identity = (metadata: unknown) => {
    if (typeof metadata !== "object" || metadata === null) return false
    const { creationTimestamp, ...rest } = metadata as Record<string, unknown>
    return (
      (creationTimestamp ?? null) === null &&
      exactKeys(rest, ["name", "namespace"]) &&
      rest.name === name &&
      rest.namespace === namespace
    )
  }
  let sealed: any
  try {
    sealed = JSON.parse(output)
  } catch {
    throw new SealFailure()
  }
  if (
    !exactKeys(sealed, ["apiVersion", "kind", "metadata", "spec"]) ||
    sealed.apiVersion !== "bitnami.com/v1alpha1" ||
    sealed.kind !== "SealedSecret" ||
    !identity(sealed.metadata) ||
    !exactKeys(sealed.spec, ["encryptedData", "template"]) ||
    !exactKeys((sealed.spec as any).template, ["metadata"]) ||
    !identity((sealed.spec as any).template.metadata) ||
    !exactKeys((sealed.spec as any).encryptedData, keys) ||
    !keys.every((key) => {
      const value = (sealed.spec as any).encryptedData[key]
      return typeof value === "string" && CIPHERTEXT.test(value)
    })
  )
    throw new SealFailure()
  const data = (sealed.spec as any).encryptedData as Record<string, string>
  return [
    "---",
    "apiVersion: bitnami.com/v1alpha1",
    "kind: SealedSecret",
    "metadata:",
    `  name: ${name}`,
    `  namespace: ${namespace}`,
    "spec:",
    "  encryptedData:",
    ...keys.map((key) => `    ${key}: ${data[key]}`),
    "  template:",
    "    metadata:",
    `      name: ${name}`,
    `      namespace: ${namespace}`,
    "",
  ].join("\n")
}

// The values go to kubeseal on standard input only.
export const seal = async (
  config: Config,
  recipe: Recipe,
  values: Record<string, string>,
): Promise<string> => {
  const child = spawn(
    config.kubeseal,
    ["--format=json", `--cert=${config.certificate}`],
    { env: { PATH: "/usr/bin:/bin", HOME: config.runtime } },
  )
  const output = collect(child)
  child.stdin.end(
    JSON.stringify({
      apiVersion: "v1",
      kind: "Secret",
      metadata: recipe.secret,
      // A literal \n stands for a newline, as the repository's seal generator
      // reads these fields.
      data: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          key,
          Buffer.from(value.replace(/\\n/g, "\n")).toString("base64"),
        ]),
      ),
    }),
  )
  return sealedManifest(recipe, await output)
}
