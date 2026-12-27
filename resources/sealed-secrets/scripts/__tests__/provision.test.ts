import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import provision from "../provision"

// Intent: the operator names the cluster whose sealing certificate is saved, so
// the CI certificate never comes from production or replaces production's. A run
// that names none keeps using the environment kept in 1Password.

const keys = path.join(__dirname, "..", "..", "keys")

const mockClusterReads: string[] = []
const mockWrites: Record<string, string> = {}

// Each cluster answers with a certificate of its own, so a file shows which one
// it came from. A computer that holds the real kubeconfigs reads no cluster here.
jest.mock("@ha/kubectl", () => ({
  kubectl: (env: string) => ({
    exec: async () => {
      mockClusterReads.push(env)
      return `certificate of the ${env} cluster`
    },
  }),
}))

jest.mock("fs/promises", () => ({
  writeFile: async (file: string, content: string) => {
    mockWrites[file] = content
  },
}))

let configurationReads: string[]
const onePasswordNaming = (env: string) =>
  ({
    get: async (name: string) => {
      configurationReads.push(name)
      return env
    },
  }) as unknown as ConfigurationApi<Configuration>

beforeEach(() => {
  configurationReads = []
  mockClusterReads.length = 0
  for (const file of Object.keys(mockWrites)) delete mockWrites[file]
})

test("--env=ci saves the CI cluster's certificate while 1Password names production", async () => {
  await provision(onePasswordNaming("production"), {}, { env: "ci" })

  expect(mockWrites).toEqual({
    [path.join(keys, "ci.pub")]: "certificate of the ci cluster",
  })
  expect(mockClusterReads).toEqual(["ci"])
  expect(configurationReads).toEqual([])
})

test("--env=production saves the production certificate while 1Password names ci", async () => {
  await provision(onePasswordNaming("ci"), {}, { env: "production" })

  expect(mockWrites).toEqual({
    [path.join(keys, "production.pub")]:
      "certificate of the production cluster",
  })
  expect(mockClusterReads).toEqual(["production"])
})

test("a run without --env saves the certificate of the environment in 1Password", async () => {
  await provision(onePasswordNaming("production"), {}, {})

  expect(mockWrites).toEqual({
    [path.join(keys, "production.pub")]:
      "certificate of the production cluster",
  })
  expect(mockClusterReads).toEqual(["production"])
})

test.each([["prod"], ["CI"], ["../ci"], [""], [true], [["ci", "production"]]])(
  "--env given as %j is refused before anything is read or written",
  async (env) => {
    await expect(
      provision(onePasswordNaming("production"), {}, { env }),
    ).rejects.toThrow("Use --env=ci or --env=production.")

    expect(configurationReads).toEqual([])
    expect(mockClusterReads).toEqual([])
    expect(mockWrites).toEqual({})
  },
)
