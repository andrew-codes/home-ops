import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import { tmpdir } from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import {
  checkSession,
  readRouter,
  refusal,
} from "../../../../../infrastructure/base/arc/isolation-job/router-session"
import { UnifiSession } from "../../../../../packages/unifi-client/src/session"
import { NODE, fakeController } from "../test-support/controller"
import { parseCiSources } from "../config"
import { run } from "../run"

// The owner took the smaller proof: the router's CI block rules are read back.
// That is the plan having nothing to change and the verification passing, in
// one read-only session.
test("reads the CI rules back without changing the controller", async () => {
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

  // A router that lacks the CI setup does not pass.
  await expect(checkSession(controller.session, config)).rejects.toThrow(
    "Router plan did not pass",
  )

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
  await expect(checkSession(controller.session, config)).resolves.toEqual({
    verified: true,
  })
  expect(controller.state.writes).toHaveLength(writes)

  // A plan with nothing to change is not the read-back: the verification can
  // still refuse, here because the controller no longer lists the CI node, so
  // its port cannot be judged.
  const clients = controller.state.clients
  controller.state.clients = []
  await expect(checkSession(controller.session, config)).rejects.toThrow(
    "Router verification did not pass",
  )
  controller.state.clients = clients

  // The log names the step that failed, never the address in the transport's
  // error.
  const unanswered = new UnifiSession(async () => {
    throw new Error("connect ETIMEDOUT 192.0.2.1:443")
  })
  expect(
    await checkSession(unanswered, config).then(
      () => "the check passed",
      refusal,
    ),
  ).toBe("The router plan step did not complete")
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
