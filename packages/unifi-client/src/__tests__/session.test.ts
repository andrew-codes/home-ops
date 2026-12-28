import { normalizeFingerprint } from "../transport"
import type { HttpRequest, HttpResponse, Transport } from "../transport"
import { UnifiApiError, UnifiSession, withUnifiSession } from "../session"

const respond = (
  status: number,
  body: unknown = {},
  headers: HttpResponse["headers"] = {},
): HttpResponse => ({ status, headers, body: JSON.stringify(body) })

const scripted = (
  ...responses: HttpResponse[]
): { transport: Transport; requests: HttpRequest[] } => {
  const requests: HttpRequest[] = []
  const queue = [...responses]
  return {
    requests,
    transport: async (request) => {
      requests.push(request)
      const next = queue.shift()
      if (!next) {
        throw new Error(`Unexpected request ${request.method} ${request.path}`)
      }
      return next
    },
  }
}

describe("UnifiSession", () => {
  test("logs in with the credentials in the body only", async () => {
    const { transport, requests } = scripted(respond(200))

    await new UnifiSession(transport).login("admin", "hunter2")

    expect(requests[0].path).toBe("/api/auth/login")
    expect(JSON.parse(requests[0].body ?? "")).toEqual({
      username: "admin",
      password: "hunter2",
      remember: false,
    })
    expect(requests[0].path).not.toContain("hunter2")
    expect(JSON.stringify(requests[0].headers)).not.toContain("hunter2")
  })

  test("a failed login names the status and never the credentials", async () => {
    const { transport } = scripted(respond(401, { message: "hunter2 wrong" }))

    const error = await new UnifiSession(transport)
      .login("admin", "hunter2")
      .catch((e) => e)

    expect(error).toBeInstanceOf(UnifiApiError)
    expect(error.status).toBe(401)
    expect(error.message).not.toContain("hunter2")
  })

  test("sends the cookie and the CSRF token on later requests and follows token updates", async () => {
    const { transport, requests } = scripted(
      respond(
        200,
        {},
        { "set-cookie": ["TOKEN=abc; path=/; httponly"], "x-csrf-token": "t1" },
      ),
      respond(200, { data: [] }, { "x-updated-csrf-token": "t2" }),
      respond(200, { data: [] }),
    )
    const session = new UnifiSession(transport)
    await session.login("admin", "pw")

    await session.get("/one")
    await session.get("/two")

    expect(requests[1].headers.Cookie).toBe("TOKEN=abc")
    expect(requests[1].headers["x-csrf-token"]).toBe("t1")
    expect(requests[2].headers["x-csrf-token"]).toBe("t2")
  })

  test("a write sends JSON, and a failure reports the status", async () => {
    const { transport, requests } = scripted(
      respond(200),
      respond(400, { meta: { rc: "error", msg: "api.err.Invalid" } }),
    )
    const session = new UnifiSession(transport)
    await session.login("admin", "pw")

    const error = await session
      .post<never>("/x", { a: 1 })
      .catch((e: UnifiApiError) => e)

    expect(requests[1].method).toBe("POST")
    expect(requests[1].headers["Content-Type"]).toBe("application/json")
    expect(JSON.parse(requests[1].body ?? "")).toEqual({ a: 1 })
    expect(error).toBeInstanceOf(UnifiApiError)
    expect(error.status).toBe(400)
    expect(error.message).toContain("api.err.Invalid")
  })

  test("withUnifiSession logs out even when the work fails", async () => {
    const { transport, requests } = scripted(respond(200), respond(200))

    await expect(
      withUnifiSession(
        transport,
        { username: "a", password: "b" },
        async () => {
          throw new Error("boom")
        },
      ),
    ).rejects.toThrow("boom")

    expect(requests.map((r) => r.path)).toEqual([
      "/api/auth/login",
      "/api/auth/logout",
    ])
  })
})

describe("normalizeFingerprint", () => {
  test("compares fingerprints without colons or case", () => {
    expect(normalizeFingerprint("AB:cd:01")).toBe("abcd01")
  })
})
