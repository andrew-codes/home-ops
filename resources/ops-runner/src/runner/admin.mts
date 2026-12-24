import { generateKeyPairSync } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { canonical, parseCanonical, type Json } from "./canonical.mts"
import { readConfig } from "./policy.mts"
import {
  exactKeys,
  GRANT_DOMAIN,
  ID,
  publicKey,
  verifyMessage,
  type Grant,
} from "./protocol.mts"
import { Store } from "./store.mts"

// The runner administrator's commands, run on the runner itself. No request
// from a client can reach any of them.
const USAGE = `usage: admin.mts <config> <command>
  init
  runner-key
  approver-add <device> <generation> <public key file>
  approver-revoke <device>
  authority-set <public key file>
  grant-install <file>
  grant-revoke <grant id>
  history`

const [configFile, command, ...args] = process.argv.slice(2)
const config = readConfig(configFile)
const keyFile = path.join(config.state, "runner-key.pem")
const publicKeyFile = path.join(config.state, "runner-key.pub")

const change = <T,>(work: (store: Store, now: number) => T): T => {
  const store = Store.open(config.state)
  try {
    return store.transaction((now) => work(store, now))
  } finally {
    store.close()
  }
}

const record = (store: Store, now: number, event: string, subject: string) =>
  store.db
    .prepare(
      "INSERT INTO audit (at, requester, event, reason) VALUES (?, 'administrator', ?, ?)",
    )
    .run(now, event, subject)

const commands: Record<string, () => void> = {
  init: () => {
    if (existsSync(keyFile)) throw new Error("already initialized")
    Store.create(config.state)
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    writeFileSync(
      keyFile,
      pair.privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600, flag: "wx" },
    )
    writeFileSync(
      publicKeyFile,
      pair.publicKey.export({ type: "spki", format: "pem" }),
      { flag: "wx" },
    )
  },
  "runner-key": () => {
    process.stdout.write(readFileSync(publicKeyFile, "utf8"))
  },
  "approver-add": () => {
    const [device, generationText, file] = args
    const generation = Number(generationText)
    const pem = readFileSync(file, "utf8")
    publicKey(pem)
    if (!ID.test(device) || !Number.isSafeInteger(generation) || generation < 1)
      throw new Error("invalid device or generation")
    change((store, now) => {
      const newest = store.db
        .prepare(
          "SELECT MAX(generation) AS generation FROM approvers WHERE device = ?",
        )
        .get(device)?.generation as number | null
      if (newest !== null && generation <= newest)
        throw new Error("the generation must be newer than every earlier one")
      store.db
        .prepare(
          "INSERT INTO approvers (device, generation, public_key) VALUES (?, ?, ?)",
        )
        .run(device, generation, pem)
      record(store, now, "approver-added", `${device} ${generation}`)
    })
  },
  "approver-revoke": () => {
    change((store, now) => {
      const { changes } = store.db
        .prepare("UPDATE approvers SET revoked = 1 WHERE device = ?")
        .run(args[0])
      if (!changes) throw new Error("no such device")
      record(store, now, "approver-revoked", args[0])
    })
  },
  "authority-set": () => {
    const pem = readFileSync(args[0], "utf8")
    publicKey(pem)
    change((store, now) => {
      store.set("authority", pem)
      record(store, now, "authority-set", "")
    })
  },
  "grant-install": () => {
    const file = parseCanonical(
      readFileSync(args[0], "utf8").replace(/\n$/, ""),
      8 * 1024,
    )
    if (!exactKeys(file, ["grant", "signature"]))
      throw new Error("expected a grant and its signature")
    const grant = file.grant as unknown as Grant
    if (
      !exactKeys(grant, [
        "grantId",
        "policyRevision",
        "runner",
        "home",
        "project",
        "requesters",
        "recipeDigest",
        "expires",
      ]) ||
      !ID.test(grant.grantId) ||
      !Array.isArray(grant.requesters) ||
      canonical(grant.requesters) !==
        canonical([...new Set(grant.requesters)].sort()) ||
      !(grant.expires === null || Number.isSafeInteger(grant.expires))
    )
      throw new Error("invalid grant")
    change((store, now) => {
      const authority = store.get("authority")
      if (
        !authority ||
        !verifyMessage(
          GRANT_DOMAIN,
          grant as unknown as Json,
          file.signature,
          authority,
        )
      )
        throw new Error("the grant is not signed by the grant authority")
      // A grant id is never reused, so a revoked grant cannot be put back.
      store.db
        .prepare("INSERT INTO grants (id, body, signature) VALUES (?, ?, ?)")
        .run(
          grant.grantId,
          canonical(grant as unknown as Json),
          file.signature as string,
        )
      record(store, now, "grant-installed", grant.grantId)
    })
  },
  "grant-revoke": () => {
    change((store, now) => {
      const { changes } = store.db
        .prepare("UPDATE grants SET revoked = 1 WHERE id = ?")
        .run(args[0])
      if (!changes) throw new Error("no such grant")
      record(store, now, "grant-revoked", args[0])
    })
  },
  history: () => {
    const store = Store.open(config.state)
    for (const row of store.db
      .prepare("SELECT * FROM audit ORDER BY seq")
      .all())
      console.log(JSON.stringify(row))
    store.close()
  },
}

if (!commands[command]) {
  console.error(USAGE)
  process.exit(2)
}
commands[command]()
