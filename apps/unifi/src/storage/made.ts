import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * The ids of the network and the port profile the tool created, which is what
 * remove may delete. It is kept here because the controller drops fields it does
 * not know, so neither object can carry a mark of its own.
 */
interface Made {
  networkId?: string
  profileId?: string
}

const MADE_FILE = join(
  homedir(),
  ".local/state/home-ops/unifi-storage-made.json",
)

const readMade = (file: string): Made =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Made) : {}

const recordMade = (file: string, made: Made): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `${JSON.stringify({ ...readMade(file), ...made }, null, 2)}\n`,
  )
}

export type { Made }
export { MADE_FILE, readMade, recordMade }
