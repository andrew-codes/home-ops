import { spawnSync } from "node:child_process"
import path from "node:path"
import { parseAllDocuments } from "yaml"

// Intent: the production Z-Wave JS UI image is referenced by its immutable digest,
// so a tag cannot move under the running service. The version and digest of each
// release are checked in that upgrade's rendered-manifest proof, not here, so the
// next upgrade or rollback does not edit this test.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = Record<string, any>

const root = path.join(__dirname, "../../../..")

const renderProduction = (): Doc[] => {
  const result = spawnSync(
    "kubectl",
    ["kustomize", path.join(root, "deployments/production/zwavejs")],
    { encoding: "utf8" },
  )
  if (result.status !== 0) {
    throw new Error(`kubectl kustomize failed: ${result.stderr}`)
  }
  return parseAllDocuments(result.stdout).map(
    (document) => document.toJS() as Doc,
  )
}

test("the production zwavejs image is pinned by digest", () => {
  const deployment = renderProduction().find(
    (d) => d.kind === "Deployment" && d.metadata.name === "zwavejs",
  ) as Doc
  const container = deployment.spec.template.spec.containers.find(
    (c: Doc) => c.name === "zwavejs",
  ) as Doc

  expect(container.image).toMatch(
    /^zwavejs\/zwave-js-ui:[^@\s]+@sha256:[0-9a-f]{64}$/,
  )
})
