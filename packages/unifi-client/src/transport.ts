import https from "node:https"
import { text } from "node:stream/consumers"
import tls from "node:tls"

interface HttpRequest {
  method: string
  path: string
  headers: Record<string, string>
  body?: string
}

interface HttpResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

type Transport = (request: HttpRequest) => Promise<HttpResponse>

interface HttpsTransportOptions {
  host: string
  port?: number
  /**
   * SHA-256 fingerprint of the controller certificate (hex, with or without
   * colons). The UDM serves a self-signed certificate that no CA can verify, so
   * the only meaningful check is pinning the one certificate the operator
   * trusts. Without it the connection is accepted as it is, so send no login on
   * it: `onCertificate` reports what was seen, to compare with a trusted source.
   */
  fingerprint?: string | undefined
  onCertificate?: (fingerprint256: string) => void
  timeoutMs?: number
}

const normalizeFingerprint = (value: string): string =>
  value.replace(/[^0-9a-fA-F]/g, "").toLowerCase()

/**
 * An HTTPS transport for the UniFi controller. It never builds a shell command
 * and never writes anything to disk, unlike the curl based client it replaces.
 */
type CreateConnection = (
  options: tls.ConnectionOptions,
  callback: (error: Error | null, socket?: tls.TLSSocket) => void,
) => undefined

class PinnedAgent extends https.Agent {
  private readonly connect: CreateConnection

  constructor(connect: CreateConnection) {
    super({ keepAlive: false })
    this.connect = connect
  }

  // Node calls this for each new socket. @types/node declares it on no agent, so `override` is refused here.
  createConnection(
    options: tls.ConnectionOptions,
    callback?: (error: Error | null, socket?: tls.TLSSocket) => void,
  ): undefined {
    return this.connect(options, callback as NonNullable<typeof callback>)
  }
}

const createHttpsTransport = (options: HttpsTransportOptions): Transport => {
  const pinned = options.fingerprint
    ? normalizeFingerprint(options.fingerprint)
    : undefined
  if (pinned !== undefined && !/^[0-9a-f]{64}$/.test(pinned)) {
    throw new Error(
      "The pinned controller certificate fingerprint must be 64 hex characters (SHA-256).",
    )
  }

  const timeoutMs = options.timeoutMs ?? 30_000

  return (request) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const req = https.request(
        {
          host: options.host,
          port: options.port ?? 443,
          method: request.method,
          path: request.path,
          headers: request.headers,
          // The certificate is self-signed. Chain verification would always
          // fail, so trust is decided by the pin, checked once the handshake is
          // done and before any request byte is written.
          agent: new PinnedAgent(
            (
              connectOptions: tls.ConnectionOptions,
              callback: (error: Error | null, socket?: tls.TLSSocket) => void,
            ) => {
              const socket = tls.connect({
                ...connectOptions,
                rejectUnauthorized: false,
              })
              const onError = (error: Error) => callback(error)
              const onTimeout = () => {
                const error = new Error("TLS handshake timed out")
                socket.destroy()
                callback(error)
              }
              socket.once("error", onError)
              socket.setTimeout(timeoutMs, onTimeout)
              socket.once("secureConnect", () => {
                socket.setTimeout(0)
                socket.off("timeout", onTimeout)
                const seen = socket.getPeerCertificate().fingerprint256 ?? ""
                options.onCertificate?.(seen)
                if (
                  pinned !== undefined &&
                  normalizeFingerprint(seen) !== pinned
                ) {
                  const error = new Error(
                    `The controller certificate fingerprint ${seen} does not match the pinned one.`,
                  )
                  socket.destroy()
                  callback(error)
                  return
                }
                socket.off("error", onError)
                callback(null, socket)
              })
              return undefined
            },
          ),
        },
        (res) => {
          // An answer whose connection closes part way never emits "end", and
          // the request reports no error. Reading it as a whole rejects then.
          text(res.setEncoding("utf8")).then(
            (body) =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body,
              }),
            (cause) =>
              reject(
                new Error(
                  `The connection closed before the whole answer (HTTP ${res.statusCode}) arrived.${
                    request.method === "GET"
                      ? ""
                      : " A write may have taken effect all the same."
                  }`,
                  { cause },
                ),
              ),
          )
        },
      )
      req.on("error", reject)
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error("Request timed out")),
      )
      if (request.body !== undefined) {
        req.write(request.body)
      }
      req.end()
    })
}

export type { HttpRequest, HttpResponse, HttpsTransportOptions, Transport }
export { createHttpsTransport, normalizeFingerprint }
