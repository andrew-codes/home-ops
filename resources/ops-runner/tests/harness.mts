// A disposable runner: the real service, gateway and admin programs, a stand-in
// `op` that records every read, a real kubeseal with a throwaway key, and a
// stand-in approver holding throwaway P-256 keys. Nothing here reaches
// 1Password or a cluster.
import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { generateKeyPairSync, type KeyObject } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { canonical } from "../src/runner/canonical.mts"
import {
  artifactDigest,
  certificateDigest,
  recipeDigest,
  type Config,
  type Recipe,
} from "../src/runner/policy.mts"
import {
  DECISION_DOMAIN,
  digest,
  GRANT_DOMAIN,
  PROTOCOL,
  signMessage,
  type Grant,
  type JobV1,
} from "../src/runner/protocol.mts"

export const SOURCE = path.join(import.meta.dirname, "..", "src", "runner")
export const committedRecipe = JSON.parse(
  readFileSync(path.join(SOURCE, "..", "recipe.json"), "utf8"),
) as Recipe

// Marker values: any copy of them outside the resolver and sealer is a leak.
export const TOKEN = "ops_disposable-token-MARKER"
export const VALUES: Record<string, string> = {
  password: "disposable-password-MARKER",
  username: "disposable-username-MARKER",
}

const kubeseal = realpathSync(
  execFileSync("sh", ["-c", "command -v kubeseal"], {
    encoding: "utf8",
  }).trim(),
)

export const keyPair = () =>
  generateKeyPairSync("ec", { namedCurve: "prime256v1" })

const pem = (key: KeyObject) =>
  key.export({ type: "spki", format: "pem" }) as string

export type Reply = {
  [key: string]: any
  state?: string
  reason?: string
  job?: JobV1
}

export const disposableRunner = async () => {
  // Short, because macOS allows a socket path 103 characters. The test run's
  // folder takes 65 of them there, and the service's socket is in this one.
  const root = mkdtempSync(path.join(tmpdir(), "runner-"))
  const at = (name: string) => path.join(root, name)
  for (const directory of ["state", "runtime", "credentials"])
    mkdirSync(at(directory), { mode: 0o700 })
  writeFileSync(at("credentials/op-token"), `${TOKEN}\n`, { mode: 0o600 })
  writeFileSync(at("clock-synced"), "")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:4096",
      "-nodes",
      "-keyout",
      at("sealing.key"),
      "-out",
      at("sealing.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=disposable",
    ],
    { stdio: "ignore" },
  )
  writeFileSync(
    at("op"),
    `#!/bin/sh
# Stand-in for the 1Password CLI. $4 is the reference.
[ "$OP_SERVICE_ACCOUNT_TOKEN" = "${TOKEN}" ] || exit 9
echo "$4" >> "${at("reads")}"
while [ -e "${at("hold")}" ]; do sleep 0.05; done
field=\${4##*/}
if [ -e "${at("fail")}" ]; then
  echo "failed for $4 with $OP_SERVICE_ACCOUNT_TOKEN disposable-$field-MARKER" >&2
  exit 1
fi
printf 'disposable-%s-MARKER' "$field"
`,
  )
  chmodSync(at("op"), 0o755)

  const recipe: Recipe = {
    ...committedRecipe,
    certificateSha256: certificateDigest(readFileSync(at("sealing.pem"))),
    artifactSha256: artifactDigest(SOURCE),
    opSha256: digest(readFileSync(at("op"))),
    kubesealSha256: digest(readFileSync(kubeseal)),
  }
  const config: Config = {
    runner: "disposable-runner",
    home: "disposable-home",
    project: "home-ops",
    policyRevision: 1,
    allowOnce: true,
    requesters: ["andrew-mbp", "firstmate", "mac-mini", "windows-dev"],
    recipe: at("recipe.json"),
    certificate: at("sealing.pem"),
    op: at("op"),
    kubeseal,
    state: at("state"),
    runtime: at("runtime"),
    clockSynced: at("clock-synced"),
  }
  const writeRecipe = (value: unknown) =>
    writeFileSync(at("recipe.json"), JSON.stringify(value))
  const writeConfig = (changes: Partial<Config> = {}) =>
    writeFileSync(at("config.json"), JSON.stringify({ ...config, ...changes }))
  writeRecipe(recipe)
  writeConfig()

  const admin = (...args: string[]) =>
    execFileSync(
      process.execPath,
      [path.join(SOURCE, "admin.mts"), at("config.json"), ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
  admin("init")

  const phone = keyPair()
  writeFileSync(at("phone.pub"), pem(phone.publicKey))
  admin("approver-add", "phone", "1", at("phone.pub"))
  const authority = keyPair()
  writeFileSync(at("authority.pub"), pem(authority.publicKey))
  admin("authority-set", at("authority.pub"))

  let service: ChildProcess | undefined
  let log = ""
  const start = async () => {
    service = spawn(
      process.execPath,
      // clock.mts lets a test move the service's clock past a lifetime.
      [
        "--import",
        path.join(import.meta.dirname, "clock.mts"),
        path.join(SOURCE, "serve.mts"),
        at("config.json"),
      ],
      {
        env: {
          PATH: process.env.PATH,
          CREDENTIALS_DIRECTORY: at("credentials"),
          CLOCK_OFFSET_FILE: at("clock-offset"),
          CRASH_FILE: at("crash"),
        },
      },
    )
    service.stderr!.on("data", (chunk) => (log += chunk))
    await new Promise<void>((resolve, reject) => {
      service!.stdout!.on("data", (chunk) => {
        log += chunk
        if (log.includes("listening")) resolve()
      })
      service!.once("exit", () => reject(new Error(`service exited: ${log}`)))
    })
  }
  const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
    if (!service || service.exitCode !== null || service.signalCode) return
    const exited = once(service, "exit")
    service.kill(signal)
    await exited
  }
  await start()
  const crashAt = async (
    point: "before-commit" | "after-commit",
    during: () => Promise<unknown>,
  ) => {
    const exited = once(service!, "exit")
    writeFileSync(at("crash"), point)
    await during().catch(() => {})
    await exited
  }

  const replies: string[] = []
  // Through the gateway an SSH key's forced command runs.
  const send = (requester: string, text: string): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const gateway = spawn(process.execPath, [
        path.join(SOURCE, "gateway.mts"),
        at("runtime/runner.sock"),
        requester,
      ])
      let output = ""
      gateway.stdout.on("data", (chunk) => (output += chunk))
      gateway.on("close", () => {
        replies.push(output)
        try {
          resolve(JSON.parse(output))
        } catch {
          reject(new Error(`no reply: ${output}`))
        }
      })
      gateway.stdin.end(text)
    })
  const request = (requester: string, body: Record<string, unknown>) =>
    send(requester, canonical({ protocol: PROTOCOL, ...body } as never))

  const inputs = {
    name: recipe.secret.name,
    namespace: recipe.secret.namespace,
  }
  const submit = (requester = "firstmate", changes = {}) =>
    request(requester, {
      op: "submit",
      mode: "once",
      recipe: recipe.id,
      inputs,
      ...changes,
    })
  const standing = (requester = "firstmate", grant = "grant-1") =>
    submit(requester, { mode: "standing", grant })

  const decisionFor = (job: JobV1) => ({
    decision: "allow-once",
    home: job.home,
    runner: job.runner,
    jobId: job.jobId,
    jobDigest: digest(canonical(job as never)),
    nonce: job.nonce,
    expires: job.expires,
    device: "phone",
    generation: 1,
  })
  const decide = (
    job: JobV1,
    {
      requester = job.requester,
      changes = {},
      key = phone.privateKey,
      domain = DECISION_DOMAIN,
      // Signing what differs from what is sent models an altered message.
      signed = undefined as Record<string, unknown> | undefined,
    } = {},
  ) => {
    const decision = { ...decisionFor(job), ...changes }
    return request(requester, {
      op: "decide",
      decision,
      signature: signMessage(domain, (signed ?? decision) as never, key),
    })
  }

  const grantBody = (changes: Partial<Grant> = {}): Grant => ({
    grantId: "grant-1",
    policyRevision: 1,
    runner: config.runner,
    home: config.home,
    project: config.project,
    requesters: ["andrew-mbp", "firstmate"],
    recipeDigest: recipeDigest(recipe),
    expires: null,
    ...changes,
  })
  const installGrant = (
    changes: Partial<Grant> = {},
    key = authority.privateKey,
  ) => {
    const grant = grantBody(changes)
    writeFileSync(
      at("grant.json"),
      canonical({
        grant,
        signature: signMessage(GRANT_DOMAIN, grant as never, key),
      } as never),
    )
    admin("grant-install", at("grant.json"))
  }

  const reads = () =>
    existsSync(at("reads"))
      ? readFileSync(at("reads"), "utf8").trim().split("\n")
      : []

  const waitForReads = async (count: number) => {
    const deadline = Date.now() + 10_000
    while (reads().length < count) {
      assert.ok(Date.now() < deadline, `never reached ${count} reads`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const advanceClock = (milliseconds: number) =>
    writeFileSync(at("clock-offset"), String(milliseconds))

  return {
    advanceClock,
    root,
    at,
    recipe,
    config,
    phone,
    writeRecipe,
    writeConfig,
    admin,
    start,
    stop,
    crashAt,
    send,
    request,
    submit,
    standing,
    decide,
    decisionFor,
    installGrant,
    grantBody,
    reads,
    waitForReads,
    replies,
    log: () => log,
    history: () =>
      admin("history")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    close: async () => {
      rmSync(at("hold"), { force: true })
      await stop("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export type DisposableRunner = Awaited<ReturnType<typeof disposableRunner>>
