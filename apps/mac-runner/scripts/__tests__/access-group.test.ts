import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the SSH and Screen Sharing lists must end with the admin as their only direct member, and
// the admin's access must never be broken on the way (the approved setup keeps the Mac reachable
// unattended). The script that does it runs here against a stand-in directory that records every
// step, so the order is checked, not only the end state.
const script = path.join(
  __dirname,
  "..",
  "..",
  "src",
  "deployment",
  "files",
  "restrict-access-group.sh",
)
const stub = path.join(
  __dirname,
  "..",
  "..",
  "test-support",
  "directory-stub.js",
)
const ADMIN = "ADMIN-0000-UUID"
const GROUP = "com.apple.access_ssh"

type Group = { members: string[]; uuids: string[]; nested: string[] }
type State = {
  groups: Record<string, Group>
  snapshots: Record<string, Group>[]
  unreadable?: boolean
  dropUuids?: boolean
  unreadableRecords?: string[]
}

const run = (
  initial: Record<string, Group>,
  options: {
    unreadable?: boolean
    dropUuids?: boolean
    unreadableRecords?: string[]
    state?: State
  } = {},
) => {
  const dir = mkdtempSync(path.join(tmpdir(), "access-group-"))
  try {
    for (const tool of ["dscl", "dseditgroup"])
      symlinkSync(stub, path.join(dir, tool))
    chmodSync(stub, 0o755)
    const stateFile = path.join(dir, "state.json")
    const first: State = options.state ?? {
      groups: initial,
      snapshots: [],
      unreadable: options.unreadable,
      dropUuids: options.dropUuids,
      unreadableRecords: options.unreadableRecords,
    }
    writeFileSync(stateFile, JSON.stringify(first))
    const play = () =>
      spawnSync("/bin/bash", [script, GROUP, "andrew"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          DIRECTORY_STATE: stateFile,
        },
      })
    const result = play()
    const state: State = JSON.parse(readFileSync(stateFile, "utf8"))
    const again = result.status === 0 ? play() : undefined
    const final: State = JSON.parse(readFileSync(stateFile, "utf8"))
    return {
      result,
      state,
      again,
      stepsAfterRerun: final.snapshots.length - state.snapshots.length,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const adminIsDirect = (g: Group) =>
  g.members.includes("andrew") && g.uuids.includes(ADMIN)
const lastLine = (out: string) => out.trim().split("\n").pop()

describe("restrict-access-group.sh", () => {
  test("a group the admin reaches only through a nested group gets the admin directly before anything is removed", () => {
    const { result, state, again, stepsAfterRerun } = run({
      [GROUP]: {
        members: ["guest"],
        uuids: ["UUID-OF-guest", "UUID-OF-hidden"],
        nested: ["NESTED-1"],
      },
    })
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    expect(lastLine(result.stdout)).toBe("yes")
    state.snapshots.forEach((groups) =>
      expect(adminIsDirect(groups[GROUP])).toBe(true),
    )
    expect(state.groups[GROUP]).toEqual({
      members: ["andrew"],
      uuids: [ADMIN],
      nested: [],
    })
    expect(lastLine(again!.stdout)).toBe("no")
    expect(stepsAfterRerun).toBe(0)
  })

  test("a user kept only in the member UUID list is removed too", () => {
    const { result, state } = run({
      [GROUP]: {
        members: ["andrew"],
        uuids: [ADMIN, "UUID-OF-hidden"],
        nested: [],
      },
    })
    expect(result.status).toBe(0)
    expect(state.groups[GROUP].uuids).toEqual([ADMIN])
  })

  test("a missing group never exists without the admin", () => {
    const { result, state } = run({})
    expect(result.status).toBe(0)
    state.snapshots.forEach((groups) => {
      if (groups[GROUP] !== undefined)
        expect(adminIsDirect(groups[GROUP])).toBe(true)
    })
    expect(state.groups[GROUP]).toEqual({
      members: ["andrew"],
      uuids: [ADMIN],
      nested: [],
    })
    expect(Object.keys(state.groups)).toEqual([GROUP])
  })

  test("a group left half built by an interrupted run is replaced", () => {
    const { result, state } = run({
      "mac-runner-pending-access": { members: [], uuids: [], nested: [] },
    })
    expect(result.status).toBe(0)
    expect(Object.keys(state.groups)).toEqual([GROUP])
  })

  test("a directory that cannot be read changes nothing and fails", () => {
    const { result, state } = run(
      { [GROUP]: { members: ["guest"], uuids: [], nested: [] } },
      { unreadable: true },
    )
    expect(result.status).not.toBe(0)
    expect(state.snapshots).toEqual([])
  })

  // Intent: access is never narrowed before the admin is read back as a direct member in both lists.
  test("an existing group whose directory refuses the admin's UUID keeps everyone and fails", () => {
    const { result, state } = run(
      {
        [GROUP]: {
          members: ["guest"],
          uuids: ["UUID-OF-guest"],
          nested: ["NESTED-1"],
        },
      },
      { dropUuids: true },
    )
    expect(result.status).not.toBe(0)
    expect(state.groups[GROUP].members).toContain("guest")
    expect(state.groups[GROUP].nested).toEqual(["NESTED-1"])
  })

  test("a missing group is never published when the admin's UUID cannot be recorded", () => {
    const { result, state } = run({}, { dropUuids: true })
    expect(result.status).not.toBe(0)
    expect(Object.keys(state.groups)).toEqual([])
  })

  // Intent: access is never narrowed on a read that failed; a record that lists but cannot be read
  // is left exactly as it was, instead of being taken for a group without the admin.
  test("an existing group listed but unreadable is left untouched and the run fails", () => {
    const { result, state } = run(
      {
        [GROUP]: {
          members: ["guest"],
          uuids: ["UUID-OF-guest"],
          nested: ["NESTED-1"],
        },
      },
      { unreadableRecords: [GROUP] },
    )
    expect(result.status).not.toBe(0)
    expect(state.snapshots).toEqual([])
    expect(state.groups[GROUP]).toEqual({
      members: ["guest"],
      uuids: ["UUID-OF-guest"],
      nested: ["NESTED-1"],
    })
  })
})
