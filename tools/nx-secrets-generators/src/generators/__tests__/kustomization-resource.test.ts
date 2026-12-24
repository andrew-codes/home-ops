import { withKustomizationResource } from "../kustomization-resource"

// Intent: the generator and the owner password rotation accept a
// kustomization.yaml list by one rule. A list the generator could not add a
// seal to, whatever shape it takes, is refused with a message that names the
// file, so the rotation stops before it changes the vault. The README promises
// these refusals.

const path = "infrastructure/production/velero/kustomization.yaml"
const resource = "velero-sealed.yaml"
const listed =
  "resources:\n  - ../../base/velero\n  - velero-repo-sealed.yaml\n"

describe("withKustomizationResource", () => {
  test("adds the seal after the last entry and keeps every other line", () => {
    expect(
      withKustomizationResource(path, `${listed}patches: []\n`, resource),
    ).toBe(
      "resources:\n  - ../../base/velero\n  - velero-repo-sealed.yaml\n  - velero-sealed.yaml\npatches: []\n",
    )
  })

  test("returns nothing when the seal is already an entry", () => {
    expect(
      withKustomizationResource(path, `${listed}  - ${resource}\n`, resource),
    ).toBeUndefined()
  })

  test("does not count the seal named under another key as listed", () => {
    expect(
      withKustomizationResource(
        path,
        `${listed}components:\n  - ${resource}\n`,
        resource,
      ),
    ).toBe(
      `resources:\n  - ../../base/velero\n  - velero-repo-sealed.yaml\n  - ${resource}\ncomponents:\n  - ${resource}\n`,
    )
  })

  test.each([
    [
      "is missing",
      undefined,
      `${path} does not exist, so ${resource} cannot be added to it.`,
    ],
    [
      "is not valid YAML",
      `${listed}  - "unclosed.yaml\n`,
      `${path} is not valid YAML.`,
    ],
    [
      "has no resources key",
      "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n",
      `${path} has no resources list.`,
    ],
    [
      "is written in brackets",
      "resources: [../../base/velero, velero-repo-sealed.yaml]\n",
      `${path} has a resources key that is not a list with one entry per line.`,
    ],
    [
      "has entries written without dashes",
      "resources:\n  ../../base/velero:\n  velero-repo-sealed.yaml:\n",
      `${path} has a resources key that is not a list with one entry per line.`,
    ],
    [
      "has a patch among its entries",
      `${listed}  - path: replicas-patch.yaml\n`,
      `${path} has a resources entry that is not a file name on one line.`,
    ],
    [
      "has its last entry folded onto the next line, then another key",
      "resources:\n  - ../../base/velero\n  - >-\n    velero-repo-sealed.yaml\ncomponents:\n  - ../../components/extra\n",
      `${path} has a resources entry that is not a file name on one line.`,
    ],
  ])("refuses a list that %s", (_state, current, message) => {
    expect(() => withKustomizationResource(path, current, resource)).toThrow(
      message,
    )
  })
})
