import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * What the tool made, which is what remove may delete. It is kept here because
 * the controller drops a field made up to mark an object. Each object is an
 * empty file named by its id, so no run rewrites what another recorded, and two
 * at once lose nothing. An id is one object on one controller.
 */
type Kind = "networks" | "profiles"

const MADE_DIR = join(homedir(), ".local/state/home-ops/unifi-storage-made")

/** The id is a file name, and a missing one must not match anything. */
const isId = (id: unknown): id is string =>
  typeof id === "string" && /^[\w-]+$/.test(id)

/** Throws when an object of either kind could not be recorded. */
const readyMade = (dir: string): void => {
  for (const kind of ["networks", "profiles"] satisfies Kind[]) {
    mkdirSync(join(dir, kind), { recursive: true })
    accessSync(join(dir, kind), constants.W_OK)
  }
}

const addMade = (dir: string, kind: Kind, id: unknown): void => {
  if (!isId(id)) {
    throw new Error("The controller answered with no usable id.")
  }
  mkdirSync(join(dir, kind), { recursive: true })
  writeFileSync(join(dir, kind, id), "")
}

const wasMade = (dir: string, kind: Kind, id: unknown): boolean =>
  isId(id) && existsSync(join(dir, kind, id))

export type { Kind }
export { MADE_DIR, addMade, readyMade, wasMade }
