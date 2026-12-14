import type { HttpResponse, Transport } from "./transport"

/** An error from the controller. The message never carries a request body. */
class UnifiApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly path: string,
  ) {
    super(message)
    this.name = "UnifiApiError"
  }
}

const headerValue = (
  headers: HttpResponse["headers"],
  name: string,
): string | undefined => {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * A logged in session on a UniFi OS console (UDM). Cookies and the CSRF token
 * live in memory only. The password is used once, to log in, and not kept.
 */
class UnifiSession {
  private cookies = new Map<string, string>()
  private csrfToken: string | undefined

  constructor(private readonly transport: Transport) {}

  async login(username: string, password: string): Promise<void> {
    const response = await this.transport({
      method: "POST",
      path: "/api/auth/login",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, remember: false }),
    })
    if (response.status !== 200) {
      // The body is left out on purpose: it can echo the credentials' context.
      throw new UnifiApiError(
        `UniFi login failed (HTTP ${response.status}). Check the address, a local account and that it has no 2FA.`,
        response.status,
        "/api/auth/login",
      )
    }
    this.remember(response)
  }

  async logout(): Promise<void> {
    await this.transport({
      method: "POST",
      path: "/api/auth/logout",
      headers: this.headers(),
    }).catch(() => undefined)
  }

  async get<T>(path: string): Promise<T> {
    return this.send<T>("GET", path)
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>("POST", path, body)
  }

  async put<T>(path: string, body: unknown): Promise<T> {
    return this.send<T>("PUT", path, body)
  }

  async delete<T>(path: string): Promise<T> {
    return this.send<T>("DELETE", path)
  }

  private async send<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.transport({
      method,
      path,
      headers: {
        ...this.headers(),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    this.remember(response)
    if (response.status < 200 || response.status >= 300) {
      throw new UnifiApiError(
        `UniFi ${method} ${path} failed (HTTP ${response.status}): ${response.body.slice(0, 300)}`,
        response.status,
        path,
      )
    }
    return (response.body ? JSON.parse(response.body) : undefined) as T
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" }
    if (this.cookies.size > 0) {
      headers.Cookie = [...this.cookies.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ")
    }
    if (this.csrfToken) {
      headers["x-csrf-token"] = this.csrfToken
    }
    return headers
  }

  private remember(response: HttpResponse): void {
    const setCookie = response.headers["set-cookie"]
    for (const cookie of Array.isArray(setCookie)
      ? setCookie
      : setCookie
        ? [setCookie]
        : []) {
      const [pair] = cookie.split(";")
      const index = pair.indexOf("=")
      if (index > 0) {
        this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1))
      }
    }
    const token =
      headerValue(response.headers, "x-updated-csrf-token") ??
      headerValue(response.headers, "x-csrf-token")
    if (token) {
      this.csrfToken = token
    }
  }
}

/** Logs in, runs `use`, and always logs out. */
const withUnifiSession = async <T>(
  transport: Transport,
  credentials: { username: string; password: string },
  use: (session: UnifiSession) => Promise<T>,
): Promise<T> => {
  const session = new UnifiSession(transport)
  await session.login(credentials.username, credentials.password)
  try {
    return await use(session)
  } finally {
    await session.logout()
  }
}

export { UnifiApiError, UnifiSession, withUnifiSession }
