// Unit tests for the helper of scripts/bin/rotate-control4-owner-password.sh.
// Run through scripts/tests/rotate-control4-owner-password.test.sh.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  newPassword,
  replaceFieldValue,
  spliceSealedValue,
} from "../bin/rotate-control4-owner-password.mjs"

test("a new password is 40 letters and digits, and differs on each call", () => {
  const first = newPassword()
  const second = newPassword()
  assert.match(first, /^[A-Za-z0-9]{40}$/)
  assert.match(second, /^[A-Za-z0-9]{40}$/)
  assert.notEqual(first, second)
})

test("replaceFieldValue sets the one field with the label and keeps the rest", () => {
  const item = {
    id: "item-id",
    fields: [
      {
        id: "lease",
        label: "lease-private-key",
        type: "CONCEALED",
        value: "L",
      },
      { id: "owner", label: "owner-password", type: "CONCEALED", value: "old" },
    ],
  }
  replaceFieldValue(item, "owner-password", "new-value")
  assert.deepEqual(item.fields, [
    { id: "lease", label: "lease-private-key", type: "CONCEALED", value: "L" },
    {
      id: "owner",
      label: "owner-password",
      type: "CONCEALED",
      value: "new-value",
    },
  ])
  assert.equal(item.id, "item-id")
})

test("replaceFieldValue refuses when the label is missing or repeated", () => {
  const missing = { fields: [{ label: "other", value: "x" }] }
  assert.throws(() => replaceFieldValue(missing, "owner-password", "v"), {
    message:
      "The item has 0 fields labelled owner-password; expected exactly one.",
  })
  const repeated = {
    fields: [
      { label: "owner-password", value: "a" },
      { label: "owner-password", value: "b" },
    ],
  }
  assert.throws(() => replaceFieldValue(repeated, "owner-password", "v"), {
    message:
      "The item has 2 fields labelled owner-password; expected exactly one.",
  })
})

const sealedFile = (owner, lease) => `---
apiVersion: bitnami.com/v1alpha1
kind: SealedSecret
metadata:
  name: control4-licenses
  namespace: default
spec:
  encryptedData:
    lease-private-key: ${lease}
    owner-password: ${owner}
  template:
    metadata:
      name: control4-licenses
      namespace: default
`

test("spliceSealedValue keeps the base ciphertext of every other key", () => {
  const base = sealedFile("BASE-OWNER", "BASE-LEASE")
  const generated = sealedFile("NEW-OWNER", "RANDOMIZED-LEASE")
  const spliced = spliceSealedValue(base, generated, "owner-password")
  assert.equal(spliced, sealedFile("NEW-OWNER", "BASE-LEASE"))
})

test("spliceSealedValue refuses when the changed key's value did not change", () => {
  const base = sealedFile("SAME", "BASE-LEASE")
  const generated = sealedFile("SAME", "RANDOMIZED-LEASE")
  assert.throws(() => spliceSealedValue(base, generated, "owner-password"), {
    message: "The sealed value for owner-password did not change.",
  })
})

test("spliceSealedValue refuses when the two files hold different keys", () => {
  const base = sealedFile("BASE-OWNER", "BASE-LEASE")
  const generated = base.replace("    lease-private-key: BASE-LEASE\n", "")
  assert.throws(() => spliceSealedValue(base, generated, "owner-password"), {
    message: "The sealed files do not hold the same keys.",
  })
})
