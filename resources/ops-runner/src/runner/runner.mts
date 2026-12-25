import { createPrivateKey, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { canonical, parseCanonical, type Json } from "./canonical.mts"
import {
  loadRecipe,
  readConfig,
  recipeDigest,
  type Config,
  type Recipe,
} from "./policy.mts"
import {
  CHALLENGE_LIFETIME_MS,
  DECISION_DOMAIN,
  digest,
  exactKeys,
  GRANT_DOMAIN,
  ID,
  JOB_DOMAIN,
  PROTOCOL,
  Refusal,
  REQUEST_LIMIT,
  RESULT_SCHEMA,
  signMessage,
  verifyMessage,
  type FailureReason,
  type Grant,
  type JobV1,
  type RefusalReason,
} from "./protocol.mts"
import { collect, seal, SealFailure, startRead } from "./seal.mts"
import { Store } from "./store.mts"

type Reply = { [key: string]: Json }

type JobRow = {
  id: string
  requester: string
  job: string
  state: string
  reason: string | null
  grant_id: string | null
  result: string | null
}

const rejected = (reason: RefusalReason): Reply => ({
  protocol: PROTOCOL,
  state: "rejected",
  reason,
})

// Binds protocol, job and state, and the result's digest when there is one.
const outcome = (
  job: JobV1,
  state: "completed" | "rejected" | "failed" | "started" | "unknown",
  reason: string | null,
  manifest: string | null,
): Reply => ({
  protocol: PROTOCOL,
  state,
  ...(reason ? { reason } : {}),
  ...(manifest ? { result: { schema: RESULT_SCHEMA, manifest } } : {}),
  receipt: {
    protocol: PROTOCOL,
    jobId: job.jobId,
    jobDigest: digest(canonical(job as unknown as Json)),
    state,
    resultDigest: manifest ? digest(manifest) : null,
  },
})

const log = (event: Record<string, unknown>) =>
  console.log(JSON.stringify(event))

export class Runner {
  private readonly configFile: string
  private readonly running = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(configFile: string) {
    this.configFile = configFile
  }

  // `requester` comes from the SSH key that opened the connection, never from
  // the request.
  async handle(requester: string, text: string): Promise<Reply> {
    try {
      let request: Json
      try {
        request = parseCanonical(text, REQUEST_LIMIT)
      } catch {
        throw new Refusal("unsupported")
      }
      if (
        typeof request !== "object" ||
        request === null ||
        Array.isArray(request) ||
        request.protocol !== PROTOCOL
      )
        throw new Refusal("unsupported")
      const config = this.config()
      if (!config.requesters.includes(requester))
        throw new Refusal("access-denied")
      switch (request.op) {
        case "hello":
          if (!exactKeys(request, ["op", "protocol"]))
            throw new Refusal("unsupported")
          return { protocol: PROTOCOL, runner: config.runner, requester }
        case "submit":
          return await this.submit(config, requester, request)
        case "decide":
          return await this.decide(requester, request)
        case "status":
          return this.status(requester, request)
        default:
          throw new Refusal("unsupported")
      }
    } catch (error) {
      if (!(error instanceof Refusal)) {
        // The message can carry file contents, so only the kind is logged.
        log({ event: "error", requester, kind: (error as Error).name })
        return { protocol: PROTOCOL, state: "failed", reason: "internal" }
      }
      this.auditRefusal(requester, error.reason)
      return rejected(error.reason)
    }
  }

  private config(): Config {
    try {
      return readConfig(this.configFile)
    } catch {
      throw new Refusal("policy-unavailable")
    }
  }

  private recipe(config: Config): Recipe {
    try {
      return loadRecipe(config)
    } catch {
      throw new Refusal("policy-unavailable")
    }
  }

  private token(): string {
    try {
      const token = readFileSync(
        path.join(process.env.CREDENTIALS_DIRECTORY ?? "", "op-token"),
        "utf8",
      ).trim()
      if (token) return token
    } catch {}
    throw new Refusal("policy-unavailable")
  }

  // Records the policy revision in force, so a later, older one is refused.
  observePolicy() {
    this.locked(() => {})
  }

  // Runs `work` under the store's lock with the policy as it is at that moment.
  private locked<T>(work: (store: Store, config: Config, now: number) => T): T {
    const config = this.config()
    let store: Store
    try {
      store = Store.open(config.state)
    } catch {
      throw new Refusal("policy-unavailable")
    }
    try {
      return store.transaction((now) => {
        if (!existsSync(config.clockSynced))
          throw new Refusal("policy-unavailable")
        const current = this.config()
        // A deploy from an older checkout would otherwise bring back the grants
        // that a later revision ended.
        const seen = Number(store.get("policyRevision") ?? 0)
        if (current.policyRevision < seen)
          throw new Refusal("policy-unavailable")
        store.set("policyRevision", String(current.policyRevision))
        return work(store, current, now)
      })
    } catch (error) {
      if (error instanceof Refusal) throw error
      // A corrupt, locked or unwritable store grants nothing.
      throw new Refusal("policy-unavailable")
    } finally {
      store.close()
    }
  }

  private audit(
    store: Store,
    now: number,
    job: JobV1,
    grant: string | null,
    event: string,
    reason: string | null,
  ) {
    store.db
      .prepare(
        "INSERT INTO audit (at, requester, job, recipe_digest, mode, grant_id, event, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        now,
        job.requester,
        job.jobId,
        job.recipeDigest,
        job.mode,
        grant,
        event,
        reason,
      )
    log({
      event,
      requester: job.requester,
      job: job.jobId,
      mode: job.mode,
      ...(reason ? { reason } : {}),
    })
  }

  private auditRefusal(requester: string, reason: RefusalReason) {
    log({ event: "refused", requester, reason })
    try {
      this.locked((store, _config, now) =>
        store.db
          .prepare(
            "INSERT INTO audit (at, requester, event, reason) VALUES (?, ?, 'refused', ?)",
          )
          .run(now, requester, reason),
      )
    } catch {
      // The refusal stands without its record; the journal has it.
    }
  }

  // Everything that must still hold for this job to read a secret. Called at
  // admission and again under the lock before every read.
  private check(
    store: Store,
    config: Config,
    now: number,
    job: JobV1,
    proof: { grant: string } | { device: string; generation: number },
  ): Recipe {
    if (!config.requesters.includes(job.requester))
      throw new Refusal("access-denied")
    // Runs queue one at a time, so an approval admitted in time can reach its
    // reads after the challenge died.
    if (now > job.expires) throw new Refusal("expired")
    const recipe = this.recipe(config)
    if (
      job.runner !== config.runner ||
      job.home !== config.home ||
      job.project !== config.project ||
      job.recipe !== recipe.id ||
      job.recipeDigest !== recipeDigest(recipe)
    )
      throw new Refusal("scope-mismatch")
    if ("device" in proof) {
      if (!config.allowOnce) throw new Refusal("access-denied")
      this.approver(store, proof.device, proof.generation)
      return recipe
    }
    const row = store.db
      .prepare("SELECT body, signature, revoked FROM grants WHERE id = ?")
      .get(proof.grant)
    if (!row) throw new Refusal("access-denied")
    if (row.revoked) throw new Refusal("revoked")
    const grant = JSON.parse(row.body as string) as Grant
    const authority = store.get("authority")
    if (
      !authority ||
      !verifyMessage(
        GRANT_DOMAIN,
        grant as unknown as Json,
        row.signature,
        authority,
      )
    )
      throw new Refusal("invalid-proof")
    if (grant.expires !== null && now > grant.expires)
      throw new Refusal("expired")
    if (
      grant.grantId !== proof.grant ||
      grant.policyRevision !== config.policyRevision ||
      grant.runner !== config.runner ||
      grant.home !== config.home ||
      grant.project !== config.project ||
      grant.recipeDigest !== job.recipeDigest ||
      !grant.requesters.includes(job.requester)
    )
      throw new Refusal("scope-mismatch")
    return recipe
  }

  // The device's newest enrollment, if it is that generation and not revoked.
  private approver(store: Store, device: string, generation: number) {
    const row = store.db
      .prepare(
        "SELECT generation, revoked FROM approvers WHERE device = ? ORDER BY generation DESC LIMIT 1",
      )
      .get(device)
    if (!row) throw new Refusal("invalid-proof")
    if (row.revoked || row.generation !== generation)
      throw new Refusal("revoked")
  }

  private async submit(
    config: Config,
    requester: string,
    request: Record<string, Json>,
  ): Promise<Reply> {
    const standing = request.mode === "standing"
    if (
      !exactKeys(request, [
        "op",
        "protocol",
        "mode",
        "recipe",
        "inputs",
        ...(standing ? ["grant"] : []),
      ]) ||
      (!standing && request.mode !== "once") ||
      !exactKeys(request.inputs, ["name", "namespace"])
    )
      throw new Refusal("unsupported")
    const inputs = request.inputs as JobV1["inputs"]
    const recipe = this.recipe(config)
    if (
      request.recipe !== recipe.id ||
      inputs.name !== recipe.secret.name ||
      inputs.namespace !== recipe.secret.namespace
    )
      throw new Refusal("scope-mismatch")
    // A runner with no token could only spend an approval and fail.
    this.token()

    const grant = standing ? request.grant : null
    if (standing && (typeof grant !== "string" || !ID.test(grant)))
      throw new Refusal("unsupported")

    const created = this.locked((store, current, now) => {
      const job: JobV1 = {
        protocol: PROTOCOL,
        mode: standing ? "standing" : "once",
        runner: current.runner,
        home: current.home,
        project: current.project,
        requester,
        recipe: recipe.id,
        recipeDigest: recipeDigest(recipe),
        inputs,
        inputDigest: digest(canonical(inputs)),
        destination: "requester",
        resultSchema: RESULT_SCHEMA,
        jobId: randomBytes(16).toString("hex"),
        nonce: randomBytes(32).toString("base64url"),
        expires: now + CHALLENGE_LIFETIME_MS,
      }
      if (standing)
        this.check(store, current, now, job, { grant: grant as string })
      else if (!current.allowOnce) throw new Refusal("access-denied")
      store.db
        .prepare(
          "INSERT INTO jobs (id, requester, job, state, grant_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          job.jobId,
          requester,
          canonical(job as unknown as Json),
          // A standing grant's challenge is consumed where it is issued.
          standing ? "started" : "waiting",
          grant as string | null,
        )
      this.audit(
        store,
        now,
        job,
        grant as string | null,
        standing ? "admitted" : "waiting",
        null,
      )
      const signature = signMessage(
        JOB_DOMAIN,
        job as unknown as Json,
        createPrivateKey(
          readFileSync(path.join(current.state, "runner-key.pem")),
        ),
      )
      return { job, signature }
    })
    if (standing) return this.enqueue(created.job, { grant: grant as string })
    return {
      protocol: PROTOCOL,
      state: "waiting",
      job: created.job as unknown as Json,
      signature: created.signature,
    }
  }

  private row(store: Store, requester: string, jobId: unknown): JobRow {
    const row = store.db
      .prepare("SELECT * FROM jobs WHERE id = ?")
      .get(typeof jobId === "string" ? jobId : "") as JobRow | undefined
    // Another requester's job reads the same as a job that does not exist.
    if (!row || row.requester !== requester) throw new Refusal("access-denied")
    return row
  }

  private async decide(
    requester: string,
    request: Record<string, Json>,
  ): Promise<Reply> {
    const decision = request.decision
    if (
      !exactKeys(request, ["op", "protocol", "decision", "signature"]) ||
      !exactKeys(decision, [
        "decision",
        "home",
        "runner",
        "jobId",
        "jobDigest",
        "nonce",
        "expires",
        "device",
        "generation",
      ]) ||
      typeof decision.device !== "string" ||
      !Number.isSafeInteger(decision.generation)
    )
      throw new Refusal("unsupported")
    this.token()
    const proof = {
      device: decision.device,
      generation: decision.generation as number,
    }

    const admitted = this.locked((store, config, now) => {
      const row = this.row(store, requester, decision.jobId)
      if (row.state !== "waiting") throw new Refusal("replayed")
      const job = JSON.parse(row.job) as JobV1
      // A dead challenge or a removed device ends the job for good. Returned
      // rather than thrown, so the transaction keeps that.
      const end = (reason: RefusalReason) => {
        store.db
          .prepare(
            "UPDATE jobs SET state = 'rejected', reason = ? WHERE id = ?",
          )
          .run(reason, job.jobId)
        this.audit(store, now, job, null, "rejected", reason)
        return new Refusal(reason)
      }
      if (now > job.expires) return end("expired")
      if (job.mode !== "once") throw new Refusal("invalid-proof")
      if (
        decision.decision !== "allow-once" ||
        decision.home !== job.home ||
        decision.runner !== job.runner ||
        decision.jobDigest !== digest(row.job) ||
        decision.nonce !== job.nonce ||
        decision.expires !== job.expires
      )
        throw new Refusal("invalid-proof")
      // Signature before standing of the device: only an enrolled key's own
      // decision may end the job, not a request that merely names a device.
      const enrolled = store.db
        .prepare(
          "SELECT public_key FROM approvers WHERE device = ? AND generation = ?",
        )
        .get(proof.device, proof.generation)
      if (
        !enrolled ||
        !verifyMessage(
          DECISION_DOMAIN,
          decision,
          request.signature,
          enrolled.public_key as string,
        )
      )
        throw new Refusal("invalid-proof")
      try {
        this.check(store, config, now, job, proof)
      } catch (error) {
        if (error instanceof Refusal && error.reason === "revoked")
          return end("revoked")
        throw error
      }
      store.db
        .prepare("UPDATE jobs SET state = 'started' WHERE id = ?")
        .run(job.jobId)
      this.audit(store, now, job, null, "admitted", null)
      return job
    })
    if (admitted instanceof Refusal) {
      log({ event: "refused", requester, reason: admitted.reason })
      return rejected(admitted.reason)
    }
    return this.enqueue(admitted, proof)
  }

  private status(requester: string, request: Record<string, Json>): Reply {
    if (!exactKeys(request, ["op", "protocol", "jobId"]))
      throw new Refusal("unsupported")
    return this.locked((store) => {
      const row = this.row(store, requester, request.jobId)
      const job = JSON.parse(row.job) as JobV1
      if (row.state === "waiting")
        return { protocol: PROTOCOL, state: "waiting", job: job as never }
      // Started but not running here means the service stopped mid-run. It is
      // never run again.
      const state =
        row.state === "started" && !this.running.has(row.id)
          ? "unknown"
          : (row.state as "completed" | "rejected" | "failed" | "started")
      return outcome(job, state, row.reason, row.result)
    })
  }

  // One run at a time. A queued run has spent its challenge but read nothing,
  // and is checked again before each read.
  private enqueue(
    job: JobV1,
    proof: { grant: string } | { device: string; generation: number },
  ): Promise<Reply> {
    this.running.add(job.jobId)
    const run = this.queue.then(() => this.run(job, proof))
    this.queue = run.catch(() => {})
    return run.finally(() => this.running.delete(job.jobId))
  }

  private async run(
    job: JobV1,
    proof: { grant: string } | { device: string; generation: number },
  ): Promise<Reply> {
    const grant = "grant" in proof ? proof.grant : null
    let reads = 0
    let state: "completed" | "rejected" | "failed" = "completed"
    let reason: RefusalReason | FailureReason | null = null
    let manifest: string | null = null
    try {
      const token = this.token()
      let recipe: Recipe | undefined
      const values: Record<string, string> = {}
      let pending = 1
      for (let index = 0; index < pending; index++) {
        // The read starts while the lock is held, so a revocation is wholly
        // before it, and stops it, or wholly after it.
        const started = this.locked((store, config, now) => {
          const checked = this.check(store, config, now, job, proof)
          const [key, reference] = Object.entries(checked.references)[index]
          const child = startRead(config, token, reference)
          return { checked, key, read: collect(child) }
        })
        reads++
        recipe = started.checked
        pending = Object.keys(recipe.references).length
        try {
          values[started.key] = await started.read
        } catch {
          reason = "resolver-failed"
          break
        }
        if (!values[started.key].trim()) {
          reason = "resolver-failed"
          break
        }
      }
      if (reason) state = "failed"
      else manifest = await seal(this.config(), recipe!, values)
    } catch (error) {
      if (error instanceof Refusal) {
        reason = error.reason
        state = reads ? "failed" : "rejected"
      } else {
        reason = error instanceof SealFailure ? "seal-failed" : "internal"
        state = "failed"
      }
    }
    try {
      this.locked((store, _config, now) => {
        store.db
          .prepare(
            "UPDATE jobs SET state = ?, reason = ?, result = ? WHERE id = ?",
          )
          .run(state, reason, manifest, job.jobId)
        this.audit(store, now, job, grant, state, reason)
      })
    } catch {
      // Without a durable record the result is not released.
      return outcome(job, "unknown", null, null)
    }
    return outcome(job, state, reason, manifest)
  }
}
