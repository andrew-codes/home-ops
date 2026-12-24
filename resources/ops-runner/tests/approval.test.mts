// Intent (the task's goal and the approved runner contract): rejected or stale
// approvals fetch nothing, one approval runs at most once, older peers are
// refused, and only a checked sealed manifest comes back.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import {
  copyFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import test from "node:test"
import { canonical } from "../src/runner/canonical.mts"
import { PROTOCOL } from "../src/runner/protocol.mts"
import {
  disposableRunner,
  keyPair,
  SOURCE,
  TOKEN,
  VALUES,
  type DisposableRunner,
  type Reply,
} from "./harness.mts"

const withRunner = async (work: (r: DisposableRunner) => Promise<void>) => {
  const runner = await disposableRunner()
  try {
    await work(runner)
  } finally {
    await runner.close()
  }
}

const refused = (reply: Reply, reason: string, label = "") =>
  assert.deepEqual(
    [reply.state, reply.reason],
    ["rejected", reason],
    `${label} ${JSON.stringify(reply)}`,
  )

test("an approved job returns a sealed manifest that opens to the vault's values", () =>
  withRunner(async (r) => {
    const waiting = await r.submit()
    assert.equal(waiting.state, "waiting")
    assert.deepEqual(r.reads(), [], "nothing is read before approval")

    const done = await r.decide(waiting.job!)

    assert.equal(done.state, "completed")
    assert.equal(done.result.schema, "sealed-manifest/1")
    assert.deepEqual(r.reads(), [
      "op://home-ops/mqtt-credentials/password",
      "op://home-ops/mqtt-credentials/username",
    ])
    writeFileSync(r.at("sealed.yaml"), done.result.manifest)
    const opened = JSON.parse(
      execFileSync(
        r.config.kubeseal,
        [
          "--recovery-unseal",
          "--recovery-private-key",
          r.at("sealing.key"),
          "--format=json",
        ],
        { input: done.result.manifest, encoding: "utf8" },
      ),
    )
    assert.equal(opened.metadata.name, "mqtt-credentials")
    assert.equal(opened.metadata.namespace, "default")
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(opened.data as Record<string, string>).map(([k, v]) => [
          k,
          Buffer.from(v, "base64").toString(),
        ]),
      ),
      VALUES,
    )
  }))

test("one approval presented twice at once, and again after a restart, runs once", () =>
  withRunner(async (r) => {
    const { job } = await r.submit()

    const replies = await Promise.all([r.decide(job!), r.decide(job!)])

    assert.deepEqual(replies.map((reply) => reply.state).sort(), [
      "completed",
      "rejected",
    ])
    assert.equal(
      replies.find((reply) => reply.state === "rejected")!.reason,
      "replayed",
    )
    await r.stop()
    await r.start()
    refused(await r.decide(job!), "replayed")
    assert.equal(r.reads().length, 2)
  }))

test("a decision that differs from its job in any field reads nothing", () =>
  withRunner(async (r) => {
    const { job } = await r.submit()
    const other = (await r.submit()).job!
    const decision = r.decisionFor(job!)
    const altered: Record<string, unknown> = {
      decision: "allow-always",
      home: "other-home",
      runner: "other-runner",
      jobId: other.jobId,
      jobDigest: "0".repeat(64),
      nonce: other.nonce,
      expires: job!.expires + 1,
      device: "tablet",
      generation: 2,
    }
    assert.deepEqual(
      Object.keys(altered).sort(),
      Object.keys(decision).sort(),
      "every signed field is covered",
    )

    for (const [field, value] of Object.entries(altered)) {
      // Signed as altered: the runner must compare the field to its own job.
      const reply = await r.decide(job!, { changes: { [field]: value } })
      assert.equal(reply.state, "rejected", `${field} ${JSON.stringify(reply)}`)
      // Sent altered under the signature of the true decision.
      const tampered = await r.decide(job!, {
        changes: { [field]: value },
        signed: decision,
      })
      assert.equal(tampered.state, "rejected", `${field} unsigned`)
    }

    assert.deepEqual(r.reads(), [])
    // A bad proof does not spend the job.
    assert.equal((await r.decide(job!)).state, "completed")
  }))

test("a proof from another key, another signing domain or a stale enrollment reads nothing", () =>
  withRunner(async (r) => {
    const { job } = await r.submit()

    refused(
      await r.decide(job!, { key: keyPair().privateKey }),
      "invalid-proof",
      "another device's key",
    )
    refused(
      await r.decide(job!, { domain: "infinitary-secrets-decision/1\n" }),
      "invalid-proof",
      "a Secrets decision",
    )
    assert.throws(
      () => r.admin("approver-add", "phone", "1", r.at("phone.pub")),
      "a device cannot silently enroll again",
    )
    const replacement = keyPair()
    writeFileSync(
      r.at("phone2.pub"),
      replacement.publicKey.export({ type: "spki", format: "pem" }),
    )
    r.admin("approver-add", "phone", "2", r.at("phone2.pub"))
    refused(await r.decide(job!), "revoked", "the old generation")

    const next = (await r.submit()).job!
    r.admin("approver-revoke", "phone")
    refused(
      await r.decide(next, {
        changes: { generation: 2 },
        key: replacement.privateKey,
      }),
      "revoked",
      "a removed device",
    )
    assert.deepEqual(r.reads(), [])
  }))

test("an approval after its five minutes reads nothing", () =>
  withRunner(async (r) => {
    const { job } = await r.submit()

    r.advanceClock(300_001)
    refused(await r.decide(job!), "expired")
    r.advanceClock(600_000)
    refused(await r.decide(job!), "replayed")
    assert.deepEqual(r.reads(), [])
  }))

test("a run still queued after its five minutes reads nothing", () =>
  withRunner(async (r) => {
    const first = (await r.submit()).job!
    const second = (await r.submit()).job!
    writeFileSync(r.at("hold"), "")
    const running = r.decide(first)
    await r.waitForReads(1)
    const queued = r.decide(second)
    while (r.history().filter((row) => row.event === "admitted").length < 2)
      await new Promise((resolve) => setTimeout(resolve, 20))

    r.advanceClock(300_001)
    rmSync(r.at("hold"))

    refused(await queued, "expired")
    // The held run stops before its next read.
    assert.deepEqual(
      [(await running).state, (await running).reason],
      ["failed", "expired"],
    )
    assert.equal(r.reads().length, 1)
  }))

test("a request larger than the limit is answered before it ends", () =>
  withRunner(async (r) => {
    const gateway = spawn(process.execPath, [
      path.join(SOURCE, "gateway.mts"),
      r.at("runtime/runner.sock"),
      "firstmate",
    ])
    let output = ""
    gateway.stdout.on("data", (chunk) => (output += chunk))
    gateway.stdin.on("error", () => {})

    // Standard input stays open, as a sender that never stops would leave it.
    gateway.stdin.write("x".repeat(9000))
    const timer = setTimeout(() => gateway.kill(), 5000)
    await once(gateway, "close")
    clearTimeout(timer)

    refused(JSON.parse(output || "{}"), "unsupported")
  }))

test("a pinned file or policy that changed after the job was issued reads nothing", () =>
  withRunner(async (r) => {
    copyFileSync(r.at("op"), r.at("op.original"))
    const cases: [string, () => void, () => void, string][] = [
      [
        "another recipe version",
        () => r.writeRecipe({ ...r.recipe, version: 2 }),
        () => r.writeRecipe(r.recipe),
        "scope-mismatch",
      ],
      [
        "another reference",
        () =>
          r.writeRecipe({
            ...r.recipe,
            references: {
              ...r.recipe.references,
              password: "op://home-ops/unifi/password",
            },
          }),
        () => r.writeRecipe(r.recipe),
        "scope-mismatch",
      ],
      [
        "another certificate",
        () => r.writeRecipe({ ...r.recipe, certificateSha256: "0".repeat(64) }),
        () => r.writeRecipe(r.recipe),
        "policy-unavailable",
      ],
      [
        "another build of the service",
        () => r.writeRecipe({ ...r.recipe, artifactSha256: "0".repeat(64) }),
        () => r.writeRecipe(r.recipe),
        "policy-unavailable",
      ],
      [
        "a replaced resolver",
        () =>
          writeFileSync(
            r.at("op"),
            readFileSync(r.at("op.original"), "utf8") + "\n",
          ),
        () => copyFileSync(r.at("op.original"), r.at("op")),
        "policy-unavailable",
      ],
      [
        "one-time approval turned off",
        () => r.writeConfig({ allowOnce: false }),
        () => r.writeConfig(),
        "access-denied",
      ],
      [
        "a requester removed",
        () => r.writeConfig({ requesters: ["andrew-mbp"] }),
        () => r.writeConfig(),
        "access-denied",
      ],
      [
        "another home",
        () => r.writeConfig({ home: "other-home" }),
        () => r.writeConfig(),
        "scope-mismatch",
      ],
      [
        "an unreadable policy",
        () => writeFileSync(r.at("config.json"), "{"),
        () => r.writeConfig(),
        "policy-unavailable",
      ],
      [
        "a clock that is not synchronized",
        () => rmSync(r.at("clock-synced")),
        () => writeFileSync(r.at("clock-synced"), ""),
        "policy-unavailable",
      ],
      [
        "a clock set back",
        () => r.advanceClock(-60_000),
        () => r.advanceClock(0),
        "policy-unavailable",
      ],
      [
        "no token",
        () => rmSync(r.at("credentials/op-token")),
        () => writeFileSync(r.at("credentials/op-token"), TOKEN),
        "policy-unavailable",
      ],
    ]

    for (const [label, change, undo, reason] of cases) {
      const { job } = await r.submit()
      change()
      refused(await r.decide(job!), reason, label)
      undo()
    }

    assert.deepEqual(r.reads(), [])
  }))

test("a request outside the protocol, the recipe or the requester's own jobs reads nothing", () =>
  withRunner(async (r) => {
    const { job } = await r.submit("firstmate")
    const hello = canonical({ op: "hello", protocol: PROTOCOL })
    assert.equal((await r.send("firstmate", hello)).runner, r.config.runner)

    const messages: [string, string, string][] = [
      ["no protocol", canonical({ op: "hello" }), "unsupported"],
      [
        "an older protocol",
        canonical({ op: "hello", protocol: "runner-job-approval-v0" }),
        "unsupported",
      ],
      [
        "a duplicated field",
        `{"op":"hello","op":"hello","protocol":"${PROTOCOL}"}`,
        "unsupported",
      ],
      ["a padded message", ` ${hello}`, "unsupported"],
      [
        "an unknown field",
        canonical({ extra: 1, op: "hello", protocol: PROTOCOL }),
        "unsupported",
      ],
      [
        "an unknown operation",
        canonical({ op: "export", protocol: PROTOCOL }),
        "unsupported",
      ],
      [
        "an oversized message",
        canonical({ op: "x".repeat(10_000), protocol: PROTOCOL }),
        "unsupported",
      ],
    ]
    for (const [label, message, reason] of messages)
      refused(await r.send("firstmate", message), reason, label)

    refused(await r.submit("gaming-pc"), "access-denied")
    refused(
      await r.submit("firstmate", {
        inputs: { name: "regcred", namespace: "default" },
      }),
      "scope-mismatch",
    )
    refused(
      await r.submit("firstmate", {
        inputs: { name: "mqtt-credentials", namespace: "velero" },
      }),
      "scope-mismatch",
    )
    refused(
      await r.submit("firstmate", { recipe: "other-recipe" }),
      "scope-mismatch",
    )
    refused(await r.submit("firstmate", { command: "printenv" }), "unsupported")
    refused(
      await r.decide(job!, { requester: "windows-dev" }),
      "access-denied",
      "another requester deciding",
    )
    refused(
      await r.request("windows-dev", { op: "status", jobId: job!.jobId }),
      "access-denied",
      "another requester reading",
    )
    assert.deepEqual(r.reads(), [])
  }))

test("a run interrupted by a crash is unknown and is never run again", () =>
  withRunner(async (r) => {
    const { job } = await r.submit()
    writeFileSync(r.at("hold"), "")
    const lost = r.decide(job!).catch(() => undefined)
    await r.waitForReads(1)

    await r.stop("SIGKILL")
    await lost
    rmSync(r.at("hold"))
    await r.start()

    const status = await r.request("firstmate", {
      op: "status",
      jobId: job!.jobId,
    })
    assert.equal(status.state, "unknown")
    refused(await r.decide(job!), "replayed")
    assert.equal(r.reads().length, 1)
  }))

for (const point of ["before-commit", "after-commit"] as const) {
  test(`a crash ${point.replace("-", " the ")} leaves the policy store usable`, () =>
    withRunner(async (r) => {
      await r.crashAt(point, () => r.submit())
      await r.start()

      assert.equal((await r.submit()).state, "waiting")
    }))
}

test("no reply, log line or state file holds the token or a value, even when the resolver fails loudly", () =>
  withRunner(async (r) => {
    const completed = (await r.submit()).job!
    await r.decide(completed)
    writeFileSync(r.at("fail"), "")
    const failing = (await r.submit()).job!

    const failed = await r.decide(failing)

    assert.deepEqual(
      [failed.state, failed.reason, failed.result],
      ["failed", "resolver-failed", undefined],
    )
    // Every file under a folder; the socket has no content to read.
    const contents = (folder: string, skip: string[] = []) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name))
        .filter((file) => !skip.some((part) => file.includes(part)))
        .map((file) => readFileSync(file, "latin1"))
    const checkout = path.join(SOURCE, "..", "..")
    const seen = [
      r.replies.join(""),
      r.log(),
      JSON.stringify(r.history()),
      ...contents(r.at("state")),
      ...contents(r.at("runtime")),
      // The test sources define the markers.
      ...contents(checkout, [path.join(checkout, "tests") + path.sep]),
    ].join("\n")
    for (const secret of [TOKEN, ...Object.values(VALUES)]) {
      assert.ok(!seen.includes(secret), `${secret} appeared`)
      assert.ok(
        !seen.includes(Buffer.from(secret).toString("base64")),
        `${secret} appeared encoded`,
      )
    }
  }))
