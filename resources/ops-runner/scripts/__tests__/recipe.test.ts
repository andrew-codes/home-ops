// Intent (the task's goal): the runner ships one reviewed sealing recipe with
// an explicit reference mapping, and its deployment is disabled by default.
import {
  onePasswordConfiguration,
  toOnePasswordReference,
} from "@ha/configuration-1password"
import { readFileSync } from "node:fs"
import path from "node:path"
import deploy from "../deploy"
import provision from "../provision"
import { requesterIds } from "../vm"

const recipe = JSON.parse(
  readFileSync(path.join(__dirname, "../../src/recipe.json"), "utf8"),
)

test("the recipe reads the references the repository registers for its Secret", () => {
  const registered = onePasswordConfiguration
    .getNames()
    .filter((name) => name.split("/")[0] === recipe.secret.name)

  expect(recipe.references).toEqual(
    Object.fromEntries(
      registered.map((name) => [
        name.split("/")[1],
        toOnePasswordReference(name, "home-ops"),
      ]),
    ),
  )
})

test("each requesting computer has a registered key field", () => {
  for (const id of requesterIds) {
    expect(onePasswordConfiguration.getNames()).toContain(
      `ops-runner/${id}-key`,
    )
  }
})

test.each([
  ["provision", provision],
  ["deploy", deploy],
])("%s reads nothing while the runner is disabled", async (_name, run) => {
  const get = jest.fn()

  await expect(run({ get } as never)).rejects.toThrow("disabled")
  expect(get).not.toHaveBeenCalled()
})
