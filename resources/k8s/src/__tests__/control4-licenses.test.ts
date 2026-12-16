import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, parseAllDocuments } from "yaml"

// Two rules of the license service's manifests
// (deployments/production/control4-licenses).

/* eslint-disable @typescript-eslint/no-explicit-any */
type Doc = Record<string, any>

const root = path.join(__dirname, "../../../..")

// Rendered: the service's own folder and the tunnel's, which generates its
// ConfigMap. Neither fetches anything.
const render = (dir: string): Doc[] => {
  const result = spawnSync("kubectl", ["kustomize", path.join(root, dir)], {
    encoding: "utf8",
  })
  if (result.status !== 0) {
    throw new Error(`kubectl kustomize ${dir} failed: ${result.stderr}`)
  }
  return documentsIn(result.stdout, dir)
}

const rendered = [
  "deployments/production/control4-licenses",
  "infrastructure/production/cloudflared",
]

// Read as written: every other manifest in the repository. Rendering them all
// would fetch remote bases, and an upstream base cannot name this service.
const manifests = (dir: string): Doc[] =>
  fs
    .readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.ya?ml$/.test(file) && !file.includes("node_modules"))
    .filter((file) => !rendered.includes(path.dirname(path.join(dir, file))))
    .flatMap((file) => {
      const relative = path.join(dir, file)
      return documentsIn(
        fs.readFileSync(path.join(root, relative), "utf8"),
        relative,
      )
    })

const documentsIn = (text: string, from: string): Doc[] =>
  parseAllDocuments(text)
    .map((document) => {
      if (document.errors.length) {
        throw new Error(`${from}: ${document.errors[0].message}`)
      }
      return document.toJS() as Doc
    })
    .filter(Boolean)

// Every object in the tree that names a Service and one of its ports: an Ingress
// backend, a Gateway route's backendRefs, or a proxy's own service list.
const serviceReferences = (
  node: unknown,
  names: string[],
): { name: string; port: string | number }[] => {
  if (Array.isArray(node)) {
    return node.flatMap((child) => serviceReferences(child, names))
  }
  if (!node || typeof node !== "object") return []
  const object = node as Doc
  const port = object.port?.number ?? object.port?.name ?? object.port
  const own =
    names.includes(object.name) && port !== undefined
      ? [{ name: object.name as string, port }]
      : []
  return own.concat(
    Object.values(object).flatMap((child) => serviceReferences(child, names)),
  )
}

let documents: Doc[]
let deployment: Doc

beforeAll(() => {
  documents = [
    ...rendered.flatMap(render),
    ...["infrastructure", "deployments", "clusters"].flatMap(manifests),
  ]
  deployment = documents.find(
    (d) => d.kind === "Deployment" && d.metadata.name === "control4-licenses",
  ) as Doc
}, 60_000)

// Intent: "make this available by a subdomain: c4.smith-simms.family that is only
// accessible on my tailnet", and the tunnel "sends drivers.andrew.codes to the
// public port only". Checked on this repository's manifests: tunnel rules, what
// each Service and the gateway's chart values expose, and Ingress or route
// backends written as a Service name and port.
describe("the license service's owner page", () => {
  test("is reached through the tailnet gateway and by no other route", () => {
    const pod = deployment.spec.template
    const container = pod.spec.containers[0]
    const setting = (name: string) =>
      Number(container.env.find((e: Doc) => e.name === name).value)
    const listening = (port: string | number) =>
      container.ports.find((p: Doc) => p.name === port)?.containerPort ?? port

    // No way around the Services: the pod opens nothing on the node itself.
    expect(pod.spec.hostNetwork).toBeUndefined()
    expect(container.ports.filter((p: Doc) => p.hostPort)).toEqual([])

    const services = documents.filter(
      (d) =>
        d.kind === "Service" &&
        Object.entries(d.spec.selector ?? {}).every(
          ([k, v]) => pod.metadata.labels[k] === v,
        ) &&
        d.spec.selector,
    )
    const names = services.map((s) => s.metadata.name as string)
    const target = (name: string, port: string | number): number => {
      const service = services.find((s) => s.metadata.name === name) as Doc
      const entry = service.spec.ports.find(
        (p: Doc) => p.port === port || p.name === port,
      )
      return listening(entry.targetPort ?? entry.port)
    }
    // A NodePort, LoadBalancer or external IP would open the page beyond the
    // cluster.
    expect(
      services.map((s) => [s.spec.type ?? "ClusterIP", s.spec.externalIPs]),
    ).toEqual(services.map(() => ["ClusterIP", undefined]))

    const tunnel = documents.find(
      (d) =>
        d.kind === "ConfigMap" &&
        d.metadata.name.startsWith("cloudflared-config"),
    ) as Doc
    const tunnelled = parse(tunnel.data["config.yaml"]).ingress.flatMap(
      (rule: Doc) => {
        if (!/^https?:/.test(rule.service)) return []
        const url = new URL(rule.service)
        const name = url.hostname.split(".")[0]
        if (!names.includes(name)) return []
        return [
          {
            hostname: rule.hostname,
            listener: target(name, Number(url.port || 80)),
          },
        ]
      },
    )
    expect(tunnelled).toEqual([
      { hostname: "drivers.andrew.codes", listener: setting("PORT") },
    ])

    const ownerRoutes = documents
      .filter((d) => d.kind !== "Service")
      .flatMap((d) =>
        serviceReferences(d.spec, names)
          .filter((r) => target(r.name, r.port) === setting("OWNER_PORT"))
          .map(() => d),
      )
    expect(
      ownerRoutes.map((d) => [
        `${d.kind} ${d.metadata.name} ${d.spec.ingressClassName}`,
        d.spec.defaultBackend,
        (d.spec.rules ?? []).map((rule: Doc) => `https://${rule.host}`),
      ]),
    ).toEqual([
      // The service refuses the page's forms at any address but OWNER_URL.
      [
        "Ingress c4-gateway traefik",
        undefined,
        [container.env.find((e: Doc) => e.name === "OWNER_URL").value],
      ],
    ])

    // The gateway itself: on the tailnet only, with nothing open on the node, no
    // other Service in front of it, and its address in no manifest, the tunnel's
    // rules included.
    const gateway = documents.find(
      (d) => d.kind === "HelmRelease" && d.metadata.name === "traefik",
    ) as Doc
    const { service, ports, ...values } = gateway.spec.values
    expect(service.spec).toEqual({
      type: "LoadBalancer",
      loadBalancerClass: "tailscale",
      allocateLoadBalancerNodePorts: false,
    })
    expect(Object.keys(service).sort()).toEqual(["annotations", "spec"])
    expect(
      Object.values<Doc>(ports).filter((p) => p.nodePort || p.hostPort),
    ).toEqual([])
    expect(values.hostNetwork).toBeUndefined()
    expect(values.extraObjects.map((d: Doc) => d.kind)).toEqual(["Middleware"])
    const { name, namespace } = gateway.metadata
    expect(
      documents.filter(
        (d) =>
          (d.kind === "Service" && d.metadata.namespace === namespace) ||
          JSON.stringify(d).includes(`${name}.${namespace}`),
      ),
    ).toEqual([])
  })
})

// Intent: HOO-123's plan starts the service only with the supplied signing key
// and an owner password. Every pairing of unset, empty, blank and filled.
describe("the license service's start command", () => {
  const values = [undefined, "", " \n\t", "throwaway value"]
  const cases = values.flatMap((key) =>
    values.map((password) => [key, password]),
  )

  test.each(cases)(
    "with key %j and password %j starts only when both are filled",
    (key, password) => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "c4-start-"))
      try {
        fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\necho started\n", {
          mode: 0o755,
        })
        const [shell, ...args] =
          deployment.spec.template.spec.containers[0].command
        const env: Record<string, string> = {
          PATH: `${bin}:/usr/bin:/bin`,
        }
        if (key !== undefined) env.LEASE_PRIVATE_KEY = key
        if (password !== undefined) env.OWNER_PASSWORD = password
        const result = spawnSync(shell, args, {
          encoding: "utf8",
          env: env as NodeJS.ProcessEnv,
        })

        const filled = key === values[3] && password === values[3]
        expect(result.stdout).toBe(filled ? "started\n" : "")
        expect(result.status === 0).toBe(filled)
      } finally {
        fs.rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})
