// Intent (the approved runner contract): in every order of approval,
// revocation, withdrawal of the requester and restart, a secret is read only by
// a run whose approval still holds, and a one-time approval runs at most once.
//
// Bounded check: every sequence of up to LENGTH events, for both modes, on the
// real service. The expected reply is worked out here from the two rules.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import test from "node:test"
import { disposableRunner, keyPair } from "./harness.mts"

const EVENTS = ["run", "revoke", "withdraw", "restore", "restart"] as const
type Event = (typeof EVENTS)[number]
const LENGTH = 3

const sequences = (length: number): Event[][] =>
  length === 0
    ? [[]]
    : sequences(length - 1).flatMap((head) =>
        EVENTS.map((event) => [...head, event]),
      )

for (const mode of ["once", "standing"] as const) {
  test(`${mode}: every order of up to ${LENGTH} events reads only while approved`, async () => {
    const r = await disposableRunner()
    try {
      let generation = 1
      let grants = 0
      let tried = 0
      for (const sequence of sequences(LENGTH)) {
        // Only a sequence that runs can show what was read, and every shorter
        // one is the start of a longer one.
        if (!sequence.includes("run")) continue
        tried++
        const phone = keyPair()
        generation++
        writeFileSync(
          r.at("next.pub"),
          phone.publicKey.export({ type: "spki", format: "pem" }),
        )
        r.writeConfig()
        r.admin("approver-add", "phone", String(generation), r.at("next.pub"))
        const grant = `grant-${++grants}`
        if (mode === "standing") r.installGrant({ grantId: grant })
        const job = mode === "once" ? (await r.submit()).job! : undefined

        let revoked = false
        let withdrawn = false
        let spent = false
        for (const event of sequence) {
          if (event === "revoke") {
            if (mode === "once") r.admin("approver-revoke", "phone")
            else if (!revoked) r.admin("grant-revoke", grant)
            revoked = true
          } else if (event === "withdraw") {
            r.writeConfig({ requesters: ["andrew-mbp"] })
            withdrawn = true
          } else if (event === "restore") {
            r.writeConfig()
            withdrawn = false
          } else if (event === "restart") {
            await r.stop()
            await r.start()
          } else {
            const before = r.reads().length
            const reply = job
              ? await r.decide(job, {
                  key: phone.privateKey,
                  changes: { generation },
                })
              : await r.standing("firstmate", grant)
            const expected: string = withdrawn
              ? "access-denied"
              : spent
                ? "replayed"
                : revoked
                  ? "revoked"
                  : "completed"
            const label = `${sequence.join(", ")}: ${JSON.stringify(reply)}`
            assert.equal(reply.reason ?? reply.state, expected, label)
            assert.equal(
              r.reads().length - before,
              expected === "completed" ? 2 : 0,
              label,
            )
            // A one-time job ends with its first answer, unless the requester
            // was refused before the job was looked at.
            if (job && !withdrawn) spent = true
          }
        }
      }
      // 5^3 sequences less the 4^3 with no run in them.
      assert.equal(tried, 61)
    } finally {
      await r.close()
    }
  })
}
