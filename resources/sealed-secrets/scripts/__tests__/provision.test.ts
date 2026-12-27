import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { execFile } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, type Server } from "node:http"
import {
  connect,
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
  type Socket,
} from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import provision from "../provision"

// Intent: the operator names the cluster whose sealing certificate is saved, so
// the CI certificate never comes from production or replaces production's. A run
// that names none keeps using the environment kept in 1Password.

type Environment = "ci" | "production"
const environments: Environment[] = ["ci", "production"]
const otherThan = (env: Environment): Environment =>
  env === "ci" ? "production" : "ci"

const keys = path.join(__dirname, "..", "..", "keys")
const certificateOf = (env: Environment) => `certificate of the ${env} cluster`

let folder: string
let servers: Record<Environment, Server>
let refusing: { listener: TcpServer; connection: Socket }
let clusterReads: Environment[]
let configurationReads: string[]
const mockWrites: Record<string, string> = {}
const mockShell: { kubeconfig: string; settings: Record<string, string> } = {
  kubeconfig: "",
  settings: {},
}

// Runs the script's command with the real kubeseal, as @ha/kubectl does, but with
// this file's kubeconfigs and home folder. No computer's own kubeconfig is in
// reach, so a command that selects the wrong cluster still finds only a stand-in.
jest.mock("@ha/kubectl", () => ({
  kubectl: (env: string) => ({
    exec: async (command: string) =>
      (
        await promisify(execFile)("/bin/bash", ["-c", command], {
          env: {
            PATH: process.env.PATH,
            HOME: path.dirname(mockShell.kubeconfig),
            ...mockShell.settings,
            KUBECONFIG: `${mockShell.kubeconfig}-${env}`,
          },
        })
      ).stdout,
  }),
}))

jest.mock("fs/promises", () => ({
  writeFile: async (file: string, content: string) => {
    mockWrites[file] = content
  },
}))

const urlOf = (env: Environment) =>
  `http://127.0.0.1:${(servers[env].address() as AddressInfo).port}`
const kubeconfigOf = (env: Environment) =>
  path.join(folder, `kubeconfig-${env}`)
const writeKubeconfig = (env: Environment, server = urlOf(env)) =>
  writeFileSync(
    kubeconfigOf(env),
    JSON.stringify({
      apiVersion: "v1",
      kind: "Config",
      clusters: [{ name: env, cluster: { server } }],
      contexts: [{ name: env, context: { cluster: env, user: env } }],
      users: [{ name: env, user: {} }],
      "current-context": env,
    }),
  )

// The two replies kubeseal reads from a cluster: the controller's Service, trimmed
// from a real one, and the certificate through the API server's proxy.
const startCluster = async (env: Environment) => {
  const service =
    "/api/v1/namespaces/default/services/sealed-secrets-controller"
  const certificate =
    "/api/v1/namespaces/default/services/http:sealed-secrets-controller:/proxy/v1/cert.pem"
  const server = createServer((request, response) => {
    clusterReads.push(env)
    if (request.url === service) {
      response.setHeader("Content-Type", "application/json")
      response.end(
        JSON.stringify({
          apiVersion: "v1",
          kind: "Service",
          metadata: { name: "sealed-secrets-controller", namespace: "default" },
          spec: { ports: [{ port: 8080, protocol: "TCP", targetPort: 8080 }] },
        }),
      )
    } else if (request.url === certificate) {
      response.end(certificateOf(env))
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return server
}

// An address that refuses connections and that no other program can take: the local
// port of a connection this file holds open. A free or reserved port could belong
// to a program that has nothing to do with this test.
const startRefusing = async () => {
  const listener = createTcpServer()
  await once(listener.listen(0, "127.0.0.1"), "listening")
  const connection = connect(
    (listener.address() as AddressInfo).port,
    "127.0.0.1",
  )
  await once(connection, "connect")
  return { listener, connection }
}

const onePasswordNaming = (env: Environment) =>
  ({
    get: async (name: string) => {
      configurationReads.push(name)
      return env
    },
  }) as unknown as ConfigurationApi<Configuration>

beforeAll(async () => {
  folder = mkdtempSync(path.join(tmpdir(), "provision-test-"))
  servers = {
    ci: await startCluster("ci"),
    production: await startCluster("production"),
  }
  refusing = await startRefusing()
})

afterAll(() => {
  for (const env of environments) servers[env].close()
  refusing.connection.destroy()
  refusing.listener.close()
  rmSync(folder, { recursive: true })
})

const reset = () => {
  configurationReads = []
  clusterReads = []
  for (const file of Object.keys(mockWrites)) delete mockWrites[file]
  mockShell.kubeconfig = path.join(folder, "kubeconfig")
  mockShell.settings = {}
  for (const env of environments) writeKubeconfig(env)
}
beforeEach(reset)

test.each(environments)(
  "--env=%s saves that cluster's certificate while 1Password names the other one",
  async (env) => {
    await provision(onePasswordNaming(otherThan(env)), {}, { env })

    expect(mockWrites).toEqual({
      [path.join(keys, `${env}.pub`)]: certificateOf(env),
    })
    expect(new Set(clusterReads)).toEqual(new Set([env]))
    expect(configurationReads).toEqual([])
  },
)

test.each(environments)(
  "a run without --env saves the certificate of %s when 1Password names it",
  async (env) => {
    await provision(
      onePasswordNaming(env),
      {},
      {
        module: "scripts/provision.ts",
        cwd: "resources/sealed-secrets",
        verbose: true,
      },
    )

    expect(mockWrites).toEqual({
      [path.join(keys, `${env}.pub`)]: certificateOf(env),
    })
    expect(new Set(clusterReads)).toEqual(new Set([env]))
    expect(configurationReads).toEqual(["env"])
  },
)

test.each([
  [{ env: "prod" }],
  [{ env: "CI" }],
  [{ env: "../ci" }],
  [{ env: "" }],
  [{ env: true }],
  [{ env: ["ci", "production"] }],
  [{ enviroment: "ci" }],
  [{ env: "ci", enviroment: "production" }],
  [{ _: ["ci"] }],
])("%j is refused before anything is read or written", async (options) => {
  await expect(
    provision(onePasswordNaming("production"), {}, options),
  ).rejects.toThrow("Use --env=ci or --env=production")

  expect(configurationReads).toEqual([])
  expect(clusterReads).toEqual([])
  expect(mockWrites).toEqual({})
})

// The rule: a run that names a cluster reads only that cluster and saves only that
// cluster's certificate, whatever kubeseal settings the shell carries and whether
// or not the cluster answers.
//
// Each setting points kubeseal at the other cluster in its own way.
const settings: Record<string, (other: Environment) => string> = {
  SEALED_SECRETS_CERT: (other) => path.join(folder, `${other}.pub`),
  SEALED_SECRETS_KUBECONFIG: kubeconfigOf,
  SEALED_SECRETS_SERVER: urlOf,
  SEALED_SECRETS_SEALED_SECRET_FILE: (other) =>
    path.join(folder, `${other}-output.pub`),
}
const everyCombination = Object.keys(settings).reduce<string[][]>(
  (sets, name) => [...sets, ...sets.map((set) => [...set, name])],
  [[]],
)
const clusterStates: Record<string, (env: Environment) => void> = {
  answers: () => {},
  "refuses the connection": (env) =>
    writeKubeconfig(env, `http://127.0.0.1:${refusing.connection.localPort}`),
  "has no kubeconfig": (env) => rmSync(kubeconfigOf(env)),
  "has an empty kubeconfig": (env) => writeFileSync(kubeconfigOf(env), ""),
}

test.each(
  environments.flatMap((env) =>
    Object.keys(clusterStates).map((state) => [env, state] as const),
  ),
)(
  "--env=%s stays on its cluster under every combination of kubeseal settings when the cluster %s",
  async (env, state) => {
    const other = otherThan(env)
    const outcomes: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const names of everyCombination) {
      reset()
      writeFileSync(path.join(folder, `${other}.pub`), certificateOf(other))
      clusterStates[state](env)
      mockShell.settings = Object.fromEntries(
        names.map((name) => [name, settings[name](other)]),
      )

      const saved = await provision(onePasswordNaming(other), {}, { env }).then(
        () => true,
        () => false,
      )

      const combination = names.join(" ") || "no settings"
      outcomes[combination] = {
        saved,
        writes: { ...mockWrites },
        reads: [...new Set(clusterReads)],
        configurationReads,
        otherFile: readFileSync(path.join(folder, `${other}.pub`), "utf8"),
        strayFile: existsSync(path.join(folder, `${other}-output.pub`)),
      }
      expected[combination] = {
        saved: state === "answers",
        writes:
          state === "answers"
            ? { [path.join(keys, `${env}.pub`)]: certificateOf(env) }
            : {},
        reads: state === "answers" ? [env] : [],
        configurationReads: [],
        otherFile: certificateOf(other),
        strayFile: false,
      }
    }

    expect(Object.keys(outcomes)).toHaveLength(16)
    expect(outcomes).toEqual(expected)
  },
)
