// Intent (the chosen standing recipe): one reviewed recipe grant
// persists across restart, each run is audited, and the current grant and
// requester are checked before every secret read.
import assert from "node:assert/strict"
import { copyFileSync, rmSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import {
  disposableRunner,
  keyPair,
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

test("a grant runs without approval, survives a restart and records each run", () =>
  withRunner(async (r) => {
    refused(await r.standing(), "access-denied", "no grant installed")
    r.installGrant()

    assert.equal((await r.standing("firstmate")).state, "completed")
    await r.stop()
    await r.start()
    assert.equal((await r.standing("andrew-mbp")).state, "completed")

    assert.equal(r.reads().length, 4)
    assert.deepEqual(
      r
        .history()
        .filter((row) => row.mode === "standing")
        .map((row) => [row.requester, row.grant_id, row.event]),
      [
        ["firstmate", "grant-1", "admitted"],
        ["firstmate", "grant-1", "completed"],
        ["andrew-mbp", "grant-1", "admitted"],
        ["andrew-mbp", "grant-1", "completed"],
      ],
    )
  }))

test("a grant that is revoked, expired, narrower or changed reads nothing", () =>
  withRunner(async (r) => {
    assert.throws(
      () => r.installGrant({}, keyPair().privateKey),
      "only the grant authority can sign a grant",
    )
    r.installGrant()
    refused(await r.standing("mac-mini"), "scope-mismatch", "not allowed")
    refused(await r.standing("firstmate", "grant-2"), "access-denied")

    r.writeConfig({ requesters: ["andrew-mbp"] })
    refused(await r.standing(), "access-denied", "requester removed")
    r.writeConfig()
    r.writeRecipe({ ...r.recipe, version: 2 })
    refused(await r.standing(), "scope-mismatch", "recipe changed")
    r.writeRecipe(r.recipe)

    r.installGrant({ grantId: "short", expires: Date.now() + 1000 })
    r.advanceClock(2000)
    refused(await r.standing("firstmate", "short"), "expired")
    r.advanceClock(0)

    // Last of the changes: the runner refuses to go back to an earlier revision.
    r.writeConfig({ policyRevision: 2 })
    refused(await r.standing(), "scope-mismatch", "policy changed")

    r.admin("grant-revoke", "grant-1")
    refused(await r.standing(), "revoked")
    assert.throws(() => r.installGrant(), "a revoked grant cannot be put back")
    await r.stop()
    await r.start()
    assert.deepEqual(r.reads(), [])
  }))

test("a grant widened in the store, or signed by a replaced authority, reads nothing", () =>
  withRunner(async (r) => {
    r.installGrant()
    const database = new DatabaseSync(r.at("state/policy.db"))
    database.exec(
      'UPDATE grants SET body = replace(body, \'"andrew-mbp",\', \'"andrew-mbp","mac-mini",\')',
    )
    database.close()
    refused(await r.standing("mac-mini"), "invalid-proof")

    writeFileSync(
      r.at("other.pub"),
      keyPair().publicKey.export({ type: "spki", format: "pem" }),
    )
    r.admin("authority-set", r.at("other.pub"))
    refused(await r.standing(), "invalid-proof")
    assert.deepEqual(r.reads(), [])
  }))

test("a lost or older copy of the policy store admits nothing", () =>
  withRunner(async (r) => {
    r.installGrant()
    copyFileSync(r.at("state/policy.db"), r.at("before-revocation.db"))
    r.admin("grant-revoke", "grant-1")

    await r.stop()
    copyFileSync(r.at("before-revocation.db"), r.at("state/policy.db"))
    await r.start()
    refused(await r.standing(), "policy-unavailable", "restored store")

    writeFileSync(r.at("state/policy.db"), "not a database")
    refused(await r.standing(), "policy-unavailable", "corrupt store")
    rmSync(r.at("state/policy.db"))
    refused(await r.standing(), "policy-unavailable", "lost store")
    assert.throws(
      () => r.admin("init"),
      "a lost store is not silently replaced",
    )
    assert.deepEqual(r.reads(), [])
  }))

for (const [withdrawn, withdraw, reason] of [
  ["revoked grant", (r) => r.admin("grant-revoke", "grant-1"), "revoked"],
  [
    "removed requester",
    (r) => r.writeConfig({ requesters: ["andrew-mbp"] }),
    "access-denied",
  ],
] as [string, (r: DisposableRunner) => unknown, string][]) {
  test(`a ${withdrawn} stops the next read of a running job and every read of a queued one`, () =>
    withRunner(async (r) => {
      r.installGrant()
      writeFileSync(r.at("hold"), "")
      const running = r.standing()
      await r.waitForReads(1)
      const queued = r.standing()
      // Both are admitted before the withdrawal; only one has started to read.
      while (r.history().filter((row) => row.event === "admitted").length < 2)
        await new Promise((resolve) => setTimeout(resolve, 20))

      withdraw(r)
      rmSync(r.at("hold"))

      const first = await running
      const second = await queued
      assert.deepEqual(
        [first.state, first.reason, first.result],
        ["failed", reason, undefined],
      )
      refused(second, reason)
      assert.equal(r.reads().length, 1)
    }))
}

test("a removed phone stops an approved job that is still queued", () =>
  withRunner(async (r) => {
    const first = (await r.submit()).job!
    const second = (await r.submit()).job!
    writeFileSync(r.at("hold"), "")
    const running = r.decide(first)
    await r.waitForReads(1)
    const queued = r.decide(second)
    while (r.history().filter((row) => row.event === "admitted").length < 2)
      await new Promise((resolve) => setTimeout(resolve, 20))

    r.admin("approver-revoke", "phone")
    rmSync(r.at("hold"))

    assert.equal((await running).reason, "revoked")
    refused(await queued, "revoked")
    assert.equal(r.reads().length, 1)
  }))

test("an older policy revision than one already in force reads nothing", async () => {
  const r = await disposableRunner()
  try {
    r.installGrant()
    const { job } = await r.submit()
    // The deploy of a later revision restarts the service and nothing more.
    r.writeConfig({ policyRevision: 2 })
    await r.stop()
    await r.start()

    r.writeConfig()

    for (const reply of [await r.standing(), await r.decide(job!)])
      assert.deepEqual(
        [reply.state, reply.reason],
        ["rejected", "policy-unavailable"],
      )
    assert.deepEqual(r.reads(), [])
  } finally {
    await r.close()
  }
})
