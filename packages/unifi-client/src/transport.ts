import https from "node:https"
import type { PeerCertificate } from "node:tls"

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
   * trusts. Without it the connection is accepted as it is and `onCertificate`
   * reports what was seen, so the operator can pin it.
   */
  fingerprint?: string | undefined
  onCertificate?: (fingerprint256: string) => void
}

const normalizeFingerprint = (value: string): string =>
  value.replace(/[^0-9a-fA-F]/g, "").toLowerCase()

/**
 * An HTTPS transport for the UniFi controller. It never builds a shell command
 * and never writes anything to disk, unlike the curl based client it replaces.
 */
const createHttpsTransport = (options: HttpsTransportOptions): Transport => {
  const pinned = options.fingerprint
    ? normalizeFingerprint(options.fingerprint)
    : undefined

  return (request) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const req = https.request(
        {
          host: options.host,
          port: options.port ?? 443,
          method: request.method,
          path: request.path,
          headers: request.headers,
          // The certificate is self-signed. Trust is decided by the pin below
          // (or accepted knowingly when no pin is configured).
          rejectUnauthorized: false,
          checkServerIdentity: (_host: string, cert: PeerCertificate) => {
            const seen = normalizeFingerprint(cert.fingerprint256 ?? "")
            options.onCertificate?.(cert.fingerprint256 ?? "")
            if (pinned && seen !== pinned) {
              return new Error(
                `The controller certificate fingerprint ${cert.fingerprint256} does not match the pinned one.`,
              )
            }
            return undefined
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          )
        },
      )
      req.on("error", reject)
      req.setTimeout(30_000, () => req.destroy(new Error("Request timed out")))
      if (request.body !== undefined) {
        req.write(request.body)
      }
      req.end()
    })
}

export type { HttpRequest, HttpResponse, HttpsTransportOptions, Transport }
export { createHttpsTransport, normalizeFingerprint }
