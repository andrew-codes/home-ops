import { spawn } from "node:child_process"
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

const inventoryPlugins = path.join(
  __dirname,
  "../src/deployment/inventory_plugins",
)

/**
 * How ansible-playbook takes the secrets from descriptor 3. On macOS that is an extra-vars file,
 * `@/dev/fd/3`. On Linux Ansible resolves that name to one it cannot open, and a pipe with a name
 * that it can open would open for every program of this account. There Node's descriptor is a socket,
 * which no other process can open, and the inventory plugin handed_secrets reads it.
 */
const secretsReader = (): { args: string[]; env: Record<string, string> } =>
  process.platform === "darwin"
    ? { args: ["--extra-vars", "@/dev/fd/3"], env: {} }
    : {
        args: ["--inventory", "/dev/fd/3"],
        env: {
          ANSIBLE_INVENTORY_PLUGINS: inventoryPlugins,
          ANSIBLE_INVENTORY_ENABLED: "host_list,handed_secrets",
          // Without its secrets a play stops before it connects.
          ANSIBLE_INVENTORY_ANY_UNPARSED_IS_FAILED: "True",
        },
      }

/**
 * Runs a play of this deployment against the Mac. ansible-playbook starts directly, with no shell,
 * and with ssh's host key checking on, so the host trust options in `vars` decide every connection.
 * The plain variables go on its command line. The secret ones (the admin password, the operator
 * keys) go on descriptor 3, which ansible-playbook reads to its end before it connects or starts any
 * task: they are in no environment, argument or file, and no program ansible-playbook starts holds
 * the descriptor.
 */
const runPlaybook = (
  playbook: string,
  ip: string,
  vars: Record<string, unknown>,
  secrets: Record<string, SecretValue>,
): Promise<void> => {
  const yaml = secretsYaml(secrets)
  const reader = secretsReader()
  return new Promise<void>((resolve, reject) => {
    const child = spawn(
      "ansible-playbook",
      [
        "--inventory",
        `${ip},`,
        "--extra-vars",
        JSON.stringify(vars),
        ...reader.args,
        playbook,
      ],
      {
        stdio: ["ignore", "inherit", "inherit", "pipe"],
        env: {
          ...process.env,
          ...reader.env,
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
    const pipe = child.stdio[3] as NodeJS.WritableStream
    // A play that stops before it reads the pipe closes it; the stop is reported by the exit status.
    pipe.on("error", () => {
      // The error is the closed pipe itself, which the exit status already reports.
    })
    pipe.end(yaml)
  })
}

export { runPlaybook, secretsYaml }
export type { SecretValue }
