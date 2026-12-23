#!/usr/bin/env node
// A stand-in for macOS's directory tools (dscl and dseditgroup, by the name it is run as) that keeps
// groups the way the Mac does: member names and member UUIDs apart, nested groups, and `dscl -read`
// wrapping long values onto indented lines. State is a JSON file named by DIRECTORY_STATE; every
// change appends the whole directory to its `snapshots`, so a test can look at each step between
// two commands.
const fs = require("node:fs")
const path = require("node:path")

const stateFile = process.env.DIRECTORY_STATE
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
const tool = path.basename(process.argv[1])
const args = process.argv.slice(2)
const uuidOf = (user) =>
  user === "andrew" ? "ADMIN-0000-UUID" : `UUID-OF-${user}`

const save = () => {
  state.snapshots.push(JSON.parse(JSON.stringify(state.groups)))
  fs.writeFileSync(stateFile, JSON.stringify(state))
}
const fail = (code, message) => {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}
const group = (name) =>
  state.groups[name] ??
  fail(56, `<dscl_cmd> DS Error: -14136 (eDSRecordNotFound)`)
const wrap = (key, values) => {
  if (values.length === 0) return ""
  const chunks = []
  let line = ""
  for (const value of values) {
    if (line && line.length + value.length > 40) {
      chunks.push(line)
      line = ""
    }
    line += (line ? " " : "") + value
  }
  chunks.push(line)
  return chunks
    .map((chunk, index) => (index === 0 ? `${key}: ${chunk}` : ` ${chunk}`))
    .join("\n")
}

if (state.unreadable) fail(1, "directory unavailable")

if (tool === "dscl") {
  const [, op, target, key, value, extra] = args
  if (op === "-list") {
    process.stdout.write(Object.keys(state.groups).join("\n") + "\n")
  } else if (op === "-read" && target.startsWith("/Users/")) {
    process.stdout.write(`GeneratedUID: ${uuidOf(path.basename(target))}\n`)
  } else if (op === "-read") {
    if ((state.unreadableRecords ?? []).includes(path.basename(target)))
      fail(1, "record unavailable")
    const g = group(path.basename(target))
    process.stdout.write(
      [
        `GeneratedUID: GROUP-${path.basename(target)}`,
        wrap("GroupMembers", g.uuids),
        wrap("GroupMembership", g.members),
        wrap("NestedGroups", g.nested),
        `RecordName: ${path.basename(target)}`,
      ]
        .filter(Boolean)
        .join("\n") + "\n",
    )
  } else if (op === "-append" || op === "-delete") {
    const g = group(path.basename(target))
    const list = {
      GroupMembers: "uuids",
      GroupMembership: "members",
      NestedGroups: "nested",
    }[key]
    if (op === "-append") {
      if (!(state.dropUuids && key === "GroupMembers")) g[list].push(value)
    } else g[list] = g[list].filter((item) => item !== value)
    save()
  } else if (op === "-change" && key === "RecordName") {
    const g = group(path.basename(target))
    delete state.groups[value]
    state.groups[extra] = g
    save()
  } else fail(2, `unsupported dscl ${args.join(" ")}`)
} else if (tool === "dseditgroup") {
  const get = (flag) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
  const op = get("-o")
  const name = args[args.length - 1]
  if (op === "create") {
    state.groups[name] = { members: [], uuids: [], nested: [] }
  } else if (op === "delete") {
    group(name)
    delete state.groups[name]
  } else if (op === "edit") {
    const g = group(name)
    const user = get("-a") ?? get("-d")
    if (args.includes("-a")) {
      if (!g.members.includes(user)) g.members.push(user)
      if (!state.dropUuids && !g.uuids.includes(uuidOf(user)))
        g.uuids.push(uuidOf(user))
    } else {
      g.members = g.members.filter((member) => member !== user)
      g.uuids = g.uuids.filter((uuid) => uuid !== uuidOf(user))
    }
  } else fail(2, `unsupported dseditgroup ${args.join(" ")}`)
  save()
}
