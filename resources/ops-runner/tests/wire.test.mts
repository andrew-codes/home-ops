// Intent (the approved runner contract): an approving app and the runner share
// one wire format. These bytes and signatures were made with openssl and a
// throwaway key, apart from the runner's code, so an app can be built to them.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import test from "node:test"
import { canonical } from "../src/runner/canonical.mts"
import {
  DECISION_DOMAIN,
  GRANT_DOMAIN,
  JOB_DOMAIN,
  verifyMessage,
} from "../src/runner/protocol.mts"
import { disposableRunner } from "./harness.mts"

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE839fYU7cDWqQrwFgaT9I9sA2AaDu
Lr9qfN96HrLDaRXFvVXiupXxOjolRiZYl4KuDhqZEhfVQ9jWUIu8eXjs2g==
-----END PUBLIC KEY-----
`

const VECTORS = [
  {
    name: "job",
    domain: JOB_DOMAIN,
    bytes:
      '{"destination":"requester","expires":1800000000000,"home":"example-home","inputDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","inputs":{"name":"mqtt-credentials","namespace":"default"},"jobId":"0123456789abcdef0123456789abcdef","mode":"once","nonce":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","project":"home-ops","protocol":"runner-job-approval-v1","recipe":"seal-mqtt-credentials","recipeDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","requester":"firstmate","resultSchema":"sealed-manifest/1","runner":"home-ops-runner"}',
    signature:
      "MEQCIHbUDNW/l91H2oTTgaFFGdRmosxdHJdUWna0pSRJFq6cAiAOdP9QkvXsNRfvZThFT7luK6qG3myNHJv1u3EhgEdemA==",
  },
  {
    name: "decision",
    domain: DECISION_DOMAIN,
    bytes:
      '{"decision":"allow-once","device":"phone","expires":1800000000000,"generation":1,"home":"example-home","jobDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","jobId":"0123456789abcdef0123456789abcdef","nonce":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","runner":"home-ops-runner"}',
    signature:
      "MEYCIQDoPFCYSzXCgtbQ4f+5QDN1/16pHT+SkbSkQ3w8LMjmdQIhALLk+l0TFV7ropI/O4Rcs51zeGyKW/bB8/5FY1rqTo9I",
  },
  {
    name: "grant",
    domain: GRANT_DOMAIN,
    bytes:
      '{"expires":null,"grantId":"grant-1","home":"example-home","policyRevision":1,"project":"home-ops","recipeDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","requesters":["andrew-mbp","firstmate"],"runner":"home-ops-runner"}',
    signature:
      "MEQCICPtNaZrI0+Y7MhgJoUPFL8ZETvPFwN9AMmKaTyefvSfAiAUjNevhTpKGjdSJNmnQlVCSsTshufdsMAW9Apa6cNtWQ==",
  },
]

for (const { name, domain, bytes, signature } of VECTORS) {
  test(`the fixed ${name} is encoded and verified as openssl signed it`, () => {
    const value = JSON.parse(bytes)

    assert.equal(canonical(value), bytes)
    assert.equal(verifyMessage(domain, value, signature, PUBLIC_KEY), true)
  })
}

// Sorted keys and no spaces, written here rather than taken from the runner.
const sorted = (value: unknown) =>
  JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort())
      : entry,
  )
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex")

test("openssl verifies the runner's job, and the receipt binds the job and result", async () => {
  const r = await disposableRunner()
  try {
    const waiting = await r.submit()
    writeFileSync(r.at("runner.pub"), r.admin("runner-key"))
    writeFileSync(
      r.at("job"),
      `infinitary-runner-job/1\n${sorted(waiting.job)}`,
    )
    writeFileSync(r.at("job.sig"), Buffer.from(waiting.signature, "base64"))

    // Throws unless openssl accepts the signature.
    execFileSync(
      "openssl",
      [
        "dgst",
        "-sha256",
        "-verify",
        r.at("runner.pub"),
        "-signature",
        r.at("job.sig"),
        r.at("job"),
      ],
      { stdio: "pipe" },
    )

    const done = await r.decide(waiting.job!)
    assert.deepEqual(done.receipt, {
      protocol: "runner-job-approval-v1",
      jobId: waiting.job!.jobId,
      jobDigest: sha256(sorted(waiting.job)),
      state: "completed",
      resultDigest: sha256(done.result.manifest),
    })
    const status = await r.request("firstmate", {
      op: "status",
      jobId: waiting.job!.jobId,
    })
    assert.deepEqual(status, done)
  } finally {
    await r.close()
  }
})
