import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

type Held = "yes" | "no" | "unreadable"
type Sighting = { pid: number; held: Held; isPlaybook: boolean }

/**
 * A shell function, `walk`, that records for its own process and each ancestor below `stopPid`
 * whether the process's arguments or environment hold the canary in `<dir>/needle`, and whether it
 * is ansible-playbook. Call it as `walk "$@"`: it reads its own arguments and environment directly,
 * and an ancestor's with `ps -E`, which shows the environment a process was started with, except
 * for macOS's own programs (such as /bin/sh), whose environment ps leaves out: those read as
 * "unreadable", never as "no". Only those answers and the pid are written to `<dir>/seen`, never a
 * command line or an environment: the processes run with the operator's own environment, which
 * may hold other secrets. The canary is read from the file, so no grep the walk starts holds it
 * in its arguments.
 */
const walkFunction = (dir: string, stopPid: number): string => {
  if (dir.includes("'"))
    throw new Error("The walk's folder must not hold a single quote.")
  const needle = `'${dir}/needle'`
  return [
    "walk() {",
    `  if { /usr/bin/env; printf '%s\\n' "$@"; } | /usr/bin/grep -qF -f ${needle}; then held=yes; else held=no; fi`,
    "  pid=$$",
    `  while [ -n "$pid" ] && [ "$pid" -gt 1 ] && [ "$pid" != ${stopPid} ]; do`,
    `    if /bin/ps -ww -o command= -p "$pid" | /usr/bin/grep -q ansible-playbook; then playbook=yes; else playbook=no; fi`,
    `    echo "$pid $held $playbook" >> '${dir}/seen'`,
    `    pid=$(/bin/ps -o ppid= -p "$pid" | /usr/bin/tr -d ' ')`,
    `    [ -n "$pid" ] || break`,
    `    with=$(/bin/ps -E -ww -o command= -p "$pid")`,
    `    without=$(/bin/ps -ww -o command= -p "$pid")`,
    `    if printf '%s' "$with" | /usr/bin/grep -qF -f ${needle}; then held=yes`,
    `    elif [ "$with" = "$without" ]; then held=unreadable`,
    "    else held=no; fi",
    "  done",
    "}",
  ].join("\n")
}

const writeNeedle = (dir: string, needle: string): void => {
  writeFileSync(path.join(dir, "needle"), needle)
}

const readSightings = (dir: string): Sighting[] => {
  let text = ""
  try {
    text = readFileSync(path.join(dir, "seen"), "utf8")
  } catch {
    return []
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [pid, held, playbook] = line.split(" ")
      return {
        pid: Number(pid),
        held: held as Held,
        isPlaybook: playbook === "yes",
      }
    })
}

export { readSightings, walkFunction, writeNeedle }
export type { Held, Sighting }
