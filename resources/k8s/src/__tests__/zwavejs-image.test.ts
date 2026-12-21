import { spawnSync } from "node:child_process"
import path from "node:path"
import { parseAllDocuments } from "yaml"

// Intent: "Upgrade zwave to 11.28.1 in home ops", with the immutable image
// reference taken from the upstream registry. The digest is the one the registry
// returned for zwavejs/zwave-js-ui:11.28.1. Checked on the rendered production
// manifest, which is what Flux applies.

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = Record<string, any>

const root = path.join(__dirname, "../../../..")

const expectedImage =
  "zwavejs/zwave-js-ui:11.28.1@sha256:3cb6d586b87213e376a91705ad0ad1bbf22e30189e2e26c63e3aadfce79b2f5e"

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

test("the production zwavejs deployment runs 11.28.1 pinned by digest", () => {
  const deployment = renderProduction().find(
    (d) => d.kind === "Deployment" && d.metadata.name === "zwavejs",
  ) as Doc
  const container = deployment.spec.template.spec.containers.find(
    (c: Doc) => c.name === "zwavejs",
  ) as Doc

  expect(container.image).toBe(expectedImage)
})
