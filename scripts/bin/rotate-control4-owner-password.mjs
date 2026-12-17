#!/usr/bin/env node
// Helper for scripts/bin/rotate-control4-owner-password.sh. Two modes:
//
//   item <field>             Reads a 1Password item as JSON on stdin, replaces the
//                            value of the one field labelled <field> with a new random
//                            password, and writes the item JSON to stdout. The new
//                            password is never printed or passed as an argument.
//   splice <base> <sealed>   Writes to stdout the sealed file <sealed> with every
//                            encrypted value taken from <base> except the one for
//                            owner-password. The generator re-encrypts all values on
//                            each run, so this keeps the other ciphertexts unchanged.

import { randomInt } from "node:crypto"
import { readFileSync } from "node:fs"
import { stdin, stdout, argv, exit, stderr } from "node:process"

// Letters and digits only: the sealing generator rewrites literal `\n` sequences,
// and a password with none of those characters reaches the sealed value as-is.
const PASSWORD_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
const PASSWORD_LENGTH = 40

export const newPassword = () => {
  let value = ""
  for (let i = 0; i < PASSWORD_LENGTH; i++) {
    value += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]
  }
  return value
}

// Replaces the value of the single field labelled `label`. Every other field, and
// the field's own type, stay as they are.
export const replaceFieldValue = (item, label, value) => {
  const matches = (item.fields ?? []).filter((field) => field.label === label)
  if (matches.length !== 1) {
    throw new Error(
      `The item has ${matches.length} fields labelled ${label}; expected exactly one.`,
    )
  }
  matches[0].value = value
  return item
}

// One encrypted value per line, indented under encryptedData, as kubeseal writes it.
const ENCRYPTED_LINE = /^(\s+)([A-Za-z0-9._-]+): (\S+)$/

const encryptedLines = (text) => {
  const lines = text.split("\n")
  const entries = new Map()
  lines.forEach((line, index) => {
    const match = ENCRYPTED_LINE.exec(line)
    if (match) {
      entries.set(match[2], { index, line })
    }
  })
  return { lines, entries }
}

// Keeps the base's line for every key except `changedKey`, which takes the sealed
// file's line. Fails when the two files do not hold the same keys, or when the
// changed key's value did not change, since that means nothing was rotated.
export const spliceSealedValue = (baseText, sealedText, changedKey) => {
  const base = encryptedLines(baseText)
  const sealed = encryptedLines(sealedText)
  const baseKeys = [...base.entries.keys()].sort()
  const sealedKeys = [...sealed.entries.keys()].sort()
  if (JSON.stringify(baseKeys) !== JSON.stringify(sealedKeys)) {
    throw new Error("The sealed files do not hold the same keys.")
  }
  if (!base.entries.has(changedKey)) {
    throw new Error(`The base sealed file has no key ${changedKey}.`)
  }
  if (
    base.entries.get(changedKey).line === sealed.entries.get(changedKey).line
  ) {
    throw new Error(`The sealed value for ${changedKey} did not change.`)
  }
  const out = [...sealed.lines]
  for (const [key, { index }] of sealed.entries) {
    if (key !== changedKey) {
      out[index] = base.entries.get(key).line
    }
  }
  return out.join("\n")
}

const readStdin = () =>
  new Promise((resolve, reject) => {
    const chunks = []
    stdin.on("data", (chunk) => chunks.push(chunk))
    stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    stdin.on("error", reject)
  })

const main = async () => {
  const [mode, ...args] = argv.slice(2)
  if (mode === "item" && args.length === 1) {
    const item = JSON.parse(await readStdin())
    replaceFieldValue(item, args[0], newPassword())
    stdout.write(JSON.stringify(item))
    return
  }
  if (mode === "splice" && args.length === 3) {
    const [basePath, sealedPath, changedKey] = args
    const result = spliceSealedValue(
      readFileSync(basePath, "utf8"),
      readFileSync(sealedPath, "utf8"),
      changedKey,
    )
    stdout.write(result)
    return
  }
  stderr.write(
    "usage: rotate-control4-owner-password.mjs item <field> | splice <base> <sealed> <key>\n",
  )
  exit(2)
}

// Only run as a command; the tests import the functions above.
if (import.meta.url === `file://${argv[1]}`) {
  main().catch((error) => {
    // Errors name the field or key, never a value.
    stderr.write(`${error.message}\n`)
    exit(1)
  })
}
