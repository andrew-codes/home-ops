import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import { tmpdir } from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import {
  readRouter,
  readSession,
  refusal,
} from "../../../../../infrastructure/base/arc/isolation-job/router-session"
import { UnifiSession } from "../../../../../packages/unifi-client/src/session"
import { NODE, fakeController } from "../test-support/controller"
import { parseCiSources } from "../config"
import { run } from "../run"

// HOO-1045 requires the plan, verification and inventory in one read-only session.
test("reads the inventory without changing the controller", async () => {
  const controller = fakeController()
  const config = {
    host: "router.example",
    username: "test",
    password: "test",
    macbook: "10.9.0.20",
    k8s: "10.9.0.10",
    nodeHost: NODE.address,
    nodeName: NODE.hostname,
    pin: "00".repeat(32),
  }
  const sources = parseCiSources({
    macbookIps: config.macbook,
    k8sIp: config.k8s,
  })
  expect(
    await run("apply", {
      session: controller.session,
      sources,
      node: NODE,
      env: { UNIFI_CI: "apply" },
      out: () => undefined,
    }),
  ).toBe(true)
  const writes = controller.state.writes.length
  const reads: string[] = []
  // The UPnP fields of `usg`, named as the public go-unifi client lists them.
  // That list has no settings row of its own for UPnP.
  const usg = {
    key: "usg",
    upnp_enabled: false,
    upnp_nat_pmp_enabled: false,
    upnp_secure_mode: true,
  }
  let settings: Array<Record<string, unknown>> = [usg]
  let unanswered = ""
  let cutShort = ""
  const session = new UnifiSession(async ({ method, path }) => {
    reads.push(path)
    if (method !== "GET") throw new Error("unexpected write")
    if (unanswered && path.endsWith(unanswered)) {
      throw new Error("connect ETIMEDOUT 192.0.2.1:443")
    }
    let body: unknown
    if (cutShort && path.endsWith(cutShort)) {
      body = { meta: { rc: "error" }, data: [] }
    } else if (path.endsWith("/get/setting")) {
      body = { meta: { rc: "ok" }, data: settings }
    } else if (path.endsWith("/rest/portforward")) {
      body = { meta: { rc: "ok" }, data: [] }
    } else if (path.endsWith("/stat/health")) {
      body = {
        meta: { rc: "ok" },
        data: [{ subsystem: "wan", wan_ip: "8.8.8.8" }],
      }
    } else {
      const response =
        await controller.session.get<Record<string, unknown>>(path)
      body =
        path.endsWith("/rest/networkconf") || path.endsWith("/stat/sta")
          ? { ...response, meta: { rc: "ok" } }
          : response
    }
    return { status: 200, headers: {}, body: JSON.stringify(body) }
  })

  const result = await readSession(session, config)
  expect(result.networks.length).toBeGreaterThan(0)
  expect(result.forwards).toEqual([])
  expect(controller.state.writes).toHaveLength(writes)
  expect(reads.filter((item) => item.endsWith("/stat/sysinfo"))).toHaveLength(2)

  // Bug fix: a failed run could not say which step failed. It names the router
  // read, never the address in the transport's error.
  for (const [suffix, step] of [
    ["/get/setting", "settings"],
    ["/rest/portforward", "forward list"],
    ["/stat/health", "health"],
  ]) {
    unanswered = suffix
    const said = await readSession(session, config).then(
      () => "the listing went ahead",
      refusal,
    )
    expect(said).toBe(`The router ${step} step did not complete`)
  }
  unanswered = ""

  for (const [suffix, step] of [
    ["/get/setting", "settings"],
    ["/stat/health", "health"],
  ]) {
    cutShort = suffix
    await expect(readSession(session, config)).rejects.toThrow(
      `The router ${step} reply is incomplete`,
    )
  }
  cutShort = ""

  // A row other than `usg` that reports UPnP on contradicts it.
  settings = [usg, { key: "mgmt", upnp_enabled: true }]
  await expect(readSession(session, config)).rejects.toThrow(
    "Dynamic forwarding cannot be ruled out",
  )

  for (const incomplete of [
    [],
    [usg, usg],
    [usg, { key: "upnp" }, { key: "upnp" }],
  ]) {
    settings = incomplete
    await expect(readSession(session, config)).rejects.toThrow(
      "Dynamic forwarding settings are incomplete",
    )
  }

  settings = [{ key: "upnp", enabled: false, natpmp_enabled: true }, usg]
  await expect(readSession(session, config)).rejects.toThrow(
    "Dynamic forwarding cannot be ruled out",
  )

  // The listing goes ahead only when `usg` says UPnP and NAT-PMP are off and no
  // other such flag is on. Every case of the four.
  for (const reported of [false, true, undefined]) {
    for (const own of ["no row", false, true, undefined]) {
      for (const natPmp of [false, true, undefined]) {
        for (const alias of ["not reported", false, true]) {
          settings = [
            {
              ...usg,
              upnp_enabled: reported,
              upnp_nat_pmp_enabled: natPmp,
              ...(alias === "not reported" ? {} : { natpmp_enabled: alias }),
            },
            ...(own === "no row" ? [] : [{ key: "upnp", upnp_enabled: own }]),
          ]
          const off =
            reported === false &&
            (own === "no row" || own === false) &&
            natPmp === false &&
            alias !== true
          if (off) {
            await expect(readSession(session, config)).resolves.toHaveProperty(
              "dynamic_forwards_excluded",
              true,
            )
          } else {
            await expect(readSession(session, config)).rejects.toThrow(
              "Dynamic forwarding cannot be ruled out",
            )
          }
        }
      }
    }
  }
})

// HOO-1045 requires a wrong router pin to stop before credentials are sent.
test("rejects a wrong certificate pin before the router login", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "router-pin-"))
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        path.join(directory, "key.pem"),
        "-out",
        path.join(directory, "cert.pem"),
      ],
      { stdio: "ignore" },
    )
    let requests = 0
    const server = https.createServer(
      {
        key: readFileSync(path.join(directory, "key.pem")),
        cert: readFileSync(path.join(directory, "cert.pem")),
      },
      (_request, response) => {
        requests += 1
        response.end()
      },
    )
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      await expect(
        readRouter(
          {
            host: "127.0.0.1",
            username: "fixture",
            password: "fixture",
            macbook: "10.9.0.20",
            k8s: "10.9.0.10",
            nodeHost: NODE.address,
            nodeName: NODE.hostname,
            pin: "00".repeat(32),
          },
          (server.address() as AddressInfo).port,
        ),
      ).rejects.toThrow(/does not match the pinned/)
      expect(requests).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
