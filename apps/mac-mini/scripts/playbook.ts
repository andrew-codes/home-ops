import { execFileSync, spawn } from "node:child_process"
import { closeSync, constants, mkdtempSync, openSync, rmSync } from "node:fs"
import { open } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

type SecretValue = string | ReadonlyArray<string>

// Ansible's rule for a variable name; the plays name every secret they read.
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * A YAML double-quoted scalar of `text` with every character outside printable ASCII escaped:
 * YAML folds a raw line break, U+0085, U+2028 or U+2029 inside a quoted scalar into a space, so
 * only escapes carry a value whole.
 */
const quoted = (text: string): string => {
  let out = '"'
  for (const char of text) {
    const code = char.codePointAt(0) as number
    if (char === '"' || char === "\\") out += `\\${char}`
    else if (code >= 0x20 && code <= 0x7e) out += char
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`
    else out += `\\U${code.toString(16).padStart(8, "0")}`
  }
  return `${out}"`
}

/**
 * The secret variables as one YAML mapping. Every value is tagged !unsafe, so Ansible keeps a
 * password holding `{{` as written instead of reading it as a template.
 */
const secretsYaml = (secrets: Record<string, SecretValue>): string =>
  `{${Object.entries(secrets)
    .map(([name, value]) => {
      if (!variableName.test(name)) {
        throw new Error(
          `The secret variable name "${name}" is not a valid Ansible variable name.`,
        )
      }
      const text =
        typeof value === "string"
          ? `!unsafe ${quoted(value)}`
          : `[${value.map((item) => `!unsafe ${quoted(item)}`).join(", ")}]`
      return `${quoted(name)}: ${text}`
    })
    .join(", ")}}\n`

/**
 * A named pipe that gives `text` to the first program that opens it, in a folder only this account
 * can enter. The text waits in this process's memory, never on disk, and the name is removed as soon
 * as the reader has the pipe open, so no later program can open it.
 */
const namedPipe = (text: string): { file: string; close: () => void } => {
  const folder = mkdtempSync(path.join(tmpdir(), "mac-mini-secrets-"))
  const remove = () => rmSync(folder, { recursive: true, force: true })
  const file = path.join(folder, "vars")
  try {
    execFileSync("mkfifo", ["-m", "600", file])
  } catch (error) {
    remove()
    throw error
  }
  // Opening a pipe to write waits for its reader.
  void open(file, constants.O_WRONLY)
    .then(async (pipe) => {
      remove()
      try {
        await pipe.writeFile(text)
      } finally {
        await pipe.close()
      }
    })
    .catch(() => {
      // The reader went away; its own exit status reports that.
    })
  return {
    file,
    close: () => {
      try {
        // A reader that never came leaves the open above waiting, and Node with it.
        closeSync(openSync(file, constants.O_RDONLY | constants.O_NONBLOCK))
      } catch {
        // The reader had it, and its name is gone.
      }
      remove()
    },
  }
}

/**
 * Runs a play of this deployment against the Mac. ansible-playbook starts directly, with no shell,
 * and with ssh's host key checking on, so the host trust options in `vars` decide every connection.
 * The plain variables go on its command line. The secret ones (the admin password, the operator
 * keys) go on a pipe that ansible-playbook reads as an extra-vars file, `@/dev/fd/3`, before it
 * connects or starts any task: they are in no environment, argument or file, and no program
 * ansible-playbook starts holds the pipe, because Python closes it in every child. Only macOS opens
 * the pipe by that name: on Linux Ansible resolves /dev/fd/3 to a pipe name that cannot be opened,
 * so there the pipe has a name of its own (namedPipe).
 */
const runPlaybook = (
  playbook: string,
  ip: string,
  vars: Record<string, unknown>,
  secrets: Record<string, SecretValue>,
): Promise<void> => {
  const yaml = secretsYaml(secrets)
  const named = process.platform === "darwin" ? undefined : namedPipe(yaml)
  return new Promise<void>((resolve, reject) => {
    const child = spawn(
      "ansible-playbook",
      [
        "--inventory",
        `${ip},`,
        "--extra-vars",
        JSON.stringify(vars),
        "--extra-vars",
        `@${named?.file ?? "/dev/fd/3"}`,
        playbook,
      ],
      {
        stdio: ["ignore", "inherit", "inherit", named ? "ignore" : "pipe"],
        env: {
          ...process.env,
          ANSIBLE_HOST_KEY_CHECKING: "True",
          // macOS stops a forked Python worker that touches Objective-C, as Ansible's do, without this.
          OBJC_DISABLE_INITIALIZE_FORK_SAFETY: "YES",
        },
      },
    )
    child.on("error", reject)
    child.on("close", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `ansible-playbook ${playbook} ended with ${signal ?? `exit status ${code}`}.`,
            ),
          ),
    )
    if (named) return
    const pipe = child.stdio[3] as NodeJS.WritableStream
    // A play that stops before it reads the pipe closes it; the stop is reported by the exit status.
    pipe.on("error", () => {
      // The error is the closed pipe itself, which the exit status already reports.
    })
    pipe.end(yaml)
  }).finally(() => named?.close())
}

export { runPlaybook, secretsYaml }
export type { SecretValue }
