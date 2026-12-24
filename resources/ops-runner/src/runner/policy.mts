import { X509Certificate } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { canonical, type Json } from "./canonical.mts"
import { digest, exactKeys, ID, RESULT_SCHEMA } from "./protocol.mts"

export type Config = {
  runner: string
  home: string
  project: string
  // Raised by the administrator with any change of who may ask for what. A grant
  // signed for another revision no longer applies.
  policyRevision: number
  allowOnce: boolean
  requesters: string[]
  recipe: string
  certificate: string
  op: string
  kubeseal: string
  state: string
  runtime: string
  clockSynced: string
}

export type Recipe = {
  id: string
  version: number
  secret: { name: string; namespace: string }
  references: Record<string, string>
  certificateSha256: string
  artifactSha256: string
  opSha256: string
  kubesealSha256: string
  resultSchema: string
  destination: "requester"
}

export const readConfig = (file: string): Config => {
  const config = JSON.parse(readFileSync(file, "utf8"))
  const strings = [
    "runner",
    "home",
    "project",
    "recipe",
    "certificate",
    "op",
    "kubeseal",
    "state",
    "runtime",
    "clockSynced",
  ]
  if (
    !exactKeys(config, [
      ...strings,
      "policyRevision",
      "allowOnce",
      "requesters",
    ]) ||
    !strings.every((key) => typeof config[key] === "string") ||
    !Number.isSafeInteger(config.policyRevision) ||
    typeof config.allowOnce !== "boolean" ||
    !Array.isArray(config.requesters) ||
    !config.requesters.every((r) => typeof r === "string" && ID.test(r))
  )
    throw new Error("invalid config")
  return config as unknown as Config
}

// The digest of every source file of the service, so a recipe approves one
// build of the code that will hold the values.
export const artifactDigest = (directory: string): string =>
  digest(
    canonical(
      Object.fromEntries(
        readdirSync(directory)
          .filter((name) => name.endsWith(".mts"))
          .map((name) => [
            name,
            digest(readFileSync(path.join(directory, name))),
          ]),
      ),
    ),
  )

export const certificateDigest = (pem: Buffer): string =>
  digest(new X509Certificate(pem).raw)

export const recipeDigest = (recipe: Recipe): string =>
  digest(canonical(recipe as unknown as Json))

const HEX = /^[0-9a-f]{64}$/

// Reads the recipe and checks everything it pins against what is on disk now.
export const loadRecipe = (config: Config): Recipe => {
  const recipe = JSON.parse(readFileSync(config.recipe, "utf8")) as Recipe
  const references = Object.entries(recipe.references ?? {})
  if (
    !exactKeys(recipe, [
      "id",
      "version",
      "secret",
      "references",
      "certificateSha256",
      "artifactSha256",
      "opSha256",
      "kubesealSha256",
      "resultSchema",
      "destination",
    ]) ||
    !ID.test(recipe.id) ||
    !exactKeys(recipe.secret, ["name", "namespace"]) ||
    !ID.test(recipe.secret.name) ||
    !ID.test(recipe.secret.namespace) ||
    references.length === 0 ||
    !references.every(
      ([key, reference]) =>
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key) &&
        /^op:\/\/[^/]+\/[^/]+\/[^/]+$/.test(reference),
    ) ||
    ![
      recipe.certificateSha256,
      recipe.artifactSha256,
      recipe.opSha256,
      recipe.kubesealSha256,
    ].every((value) => HEX.test(value)) ||
    recipe.resultSchema !== RESULT_SCHEMA ||
    recipe.destination !== "requester"
  )
    throw new Error("invalid recipe")
  if (
    certificateDigest(readFileSync(config.certificate)) !==
      recipe.certificateSha256 ||
    artifactDigest(import.meta.dirname) !== recipe.artifactSha256 ||
    digest(readFileSync(config.op)) !== recipe.opSha256 ||
    digest(readFileSync(config.kubeseal)) !== recipe.kubesealSha256
  )
    throw new Error("pinned file changed")
  return recipe
}
