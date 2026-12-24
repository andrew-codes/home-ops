// Intent (the task's goal): the shipped recipe pins the build of the service,
// the cluster's sealing certificate and the Secret the repository already seals.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { artifactDigest, certificateDigest } from "../src/runner/policy.mts"
import { committedRecipe, SOURCE } from "./harness.mts"

const repository = path.join(import.meta.dirname, "..", "..", "..")

test("the recipe pins the committed service and the cluster's certificate", () => {
  assert.equal(
    committedRecipe.artifactSha256,
    artifactDigest(SOURCE),
    "the service's source changed: a reviewed recipe must pin the new digest",
  )
  assert.equal(
    committedRecipe.certificateSha256,
    certificateDigest(
      readFileSync(
        path.join(repository, "resources/sealed-secrets/keys/production.pub"),
      ),
    ),
  )
})

test("the recipe seals the Secret as the repository already lays it out", () => {
  const { name, namespace } = committedRecipe.secret
  const sealed = readFileSync(
    path.join(
      repository,
      `infrastructure/production/secrets/${name}-sealed.yaml`,
    ),
    "utf8",
  )
  const metadata = sealed.match(/^metadata:\n(?: {2}.*\n)+/m)![0]
  assert.match(metadata, new RegExp(`^  name: ${name}$`, "m"))
  assert.match(metadata, new RegExp(`^  namespace: ${namespace}$`, "m"))
  const data = sealed.match(/^ {2}encryptedData:\n((?: {4}.*\n)+)/m)![1]
  assert.deepEqual(
    [...data.matchAll(/^ {4}([^:]+):/gm)].map((match) => match[1]).sort(),
    Object.keys(committedRecipe.references).sort(),
  )
})
