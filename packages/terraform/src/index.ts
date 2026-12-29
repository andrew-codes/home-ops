import { onePasswordConfiguration } from "@ha/configuration-1password"
import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "path"
import sh from "shelljs"

/**
 * Where every project keeps its Terraform state: one private Backblaze B2 bucket,
 * reached through Terraform's `s3` backend. Each project's provision.tf names its own
 * key in it. The bucket and the application key come from the `terraform-state` item
 * in 1Password, so every clone reads the same states.
 */
type Backend = Record<string, string>

const readBackend = async (): Promise<Backend> => {
  const read = async (
    name:
      | "terraform-state/bucket"
      | "terraform-state/s3-url"
      | "terraform-state/key-id"
      | "terraform-state/application-key",
  ): Promise<string> => {
    const notFound = (why: string) =>
      new Error(
        `Configuration value not found, ${name}. The Terraform states live in the 1Password item terraform-state. ${why}`.trim(),
      )
    // An absent item or field makes `op read` fail; keep its reason.
    const value = (
      await onePasswordConfiguration.get(name).catch((error) => {
        throw notFound(error instanceof Error ? error.message : String(error))
      })
    )?.trim()
    if (!value) {
      throw notFound("")
    }
    return value
  }
  const bucket = await read("terraform-state/bucket")
  const s3Url = await read("terraform-state/s3-url")
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(bucket)) {
    throw new Error(
      "terraform-state/bucket is not a Backblaze bucket name (letters, digits and hyphens).",
    )
  }
  // https://s3.us-west-004.backblazeb2.com: the region is the second part of the host.
  const region = (() => {
    try {
      return new URL(s3Url).hostname.split(".")[1]
    } catch {
      return undefined
    }
  })()
  if (!region) {
    throw new Error(
      `terraform-state/s3-url must be the bucket's S3 endpoint with https://, such as https://s3.us-west-004.backblazeb2.com. It holds "${s3Url}".`,
    )
  }
  return {
    // -input=false: a clone with a leftover local state would otherwise ask whether to
    // copy it over the shared one, and answering yes would overwrite the good state.
    // The bucket name was checked above, so the space-separated value cannot be split.
    TF_CLI_ARGS_init: `-input=false -backend-config=bucket=${bucket}`,
    AWS_ACCESS_KEY_ID: await read("terraform-state/key-id"),
    AWS_SECRET_ACCESS_KEY: await read("terraform-state/application-key"),
    AWS_ENDPOINT_URL_S3: s3Url,
    AWS_REGION: region,
    // Without it Backblaze answers every write with 501. `skip_s3_checksum` in the
    // backend block alone is not enough.
    AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
  }
}

// One read of the four 1Password fields per process: a plan runs Terraform several times.
let backendRead: Promise<Backend> | undefined
const backend = (): Promise<Backend> => (backendRead ??= readBackend())

const environment = (
  vars?: Record<string, any> | undefined,
  dataDir?: string | undefined,
): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(vars ?? {})) {
    env[`TF_VAR_${key}`] = value.toString()
  }
  const terraformDataDir = path.resolve(
    dataDir ?? path.join(process.cwd(), ".terraform"),
  )
  env["TF_DATA_DIR"] = path.join(terraformDataDir, ".terraform")
  return env
}

// The provider's words for a Proxmox certificate it cannot verify. Its x509 reason names no step,
// so the note says where the step is. The state bucket's errors name no /api2 path.
const unverifiedProxmox =
  /\/api2\/json\/[^"]*": tls: failed to verify certificate/
const certificateNote =
  'The request above did not reach the Proxmox API: this computer could not verify its certificate. What earlier requests and steps of this run did is still there. See "The Proxmox certificate" in resources/k8s/README.md for how to trust it and which address it must list.'

const run = async (
  command: string,
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<string> => {
  const env = await backend()
  const output = throwIfError(
    sh.exec(command, {
      async: true,
      silent: true,
      cwd: cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...env,
        ...environment(vars, dataDir),
      },
    }),
  )
  return output.catch((error: unknown) => {
    if (error instanceof Error && unverifiedProxmox.test(error.message)) {
      error.message = `${error.message.trimEnd()}\n\n${certificateNote}`
    }
    throw error
  })
}

/**
 * A new file for one saved plan. With one name for every plan, a second `plan` could replace
 * a plan between the caller's check of it and `applyPlan`, which would then apply what nobody
 * checked. A saved plan holds the variables and the state, passwords too, and Terraform
 * creates it with the caller's umask: the folder around it, which only its owner can open, is
 * what keeps others out. It goes when the process ends, but a signal skips that.
 */
const newPlanFile = (): string => {
  const folder = mkdtempSync(path.join(tmpdir(), "terraform-plan-"))
  process.once("exit", () => rmSync(folder, { recursive: true, force: true }))
  return path.join(folder, "plan")
}

const apply = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  logger.info("Applying terraform")
  const file = newPlanFile()
  await run(
    `terraform init --upgrade && terraform plan --out="${file}" && terraform apply "${file}"`,
    vars,
    cwd,
    dataDir,
  ).finally(() => rmSync(file, { force: true }))
}

/**
 * Plans without applying: initialises, saves the plan and returns it as
 * `terraform show -json` prints it, with the file it is in, so the caller can refuse a plan
 * that destroys anything before it hands the plan to `applyPlan`. Nothing is changed.
 * With `destroy` it plans the removal of everything the state tracks.
 */
const plan = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
  { destroy = false }: { destroy?: boolean } = {},
): Promise<SavedPlan> => {
  logger.info("Planning terraform")
  const file = newPlanFile()
  await run(
    `terraform init --upgrade && terraform plan ${destroy ? "-destroy " : ""}--out="${file}"`,
    vars,
    cwd,
    dataDir,
  )
  const shown = await run(`terraform show -json "${file}"`, vars, cwd, dataDir)
  return { ...(JSON.parse(shown) as TerraformPlan), file }
}

/** Applies the plan that `plan` returned, whatever was planned since. */
const applyPlan = async (
  { file }: Pick<SavedPlan, "file">,
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  logger.info("Applying the saved terraform plan")
  await run(`terraform apply "${file}"`, vars, cwd, dataDir).finally(() =>
    rmSync(file, { force: true }),
  )
}

/**
 * The state as the shared bucket holds it, as JSON. A key that holds no state gives
 * either nothing or a state with no resources, depending on the Terraform version; both
 * mean "tracks nothing". Nothing is changed.
 */
const statePull = async (
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<string> => {
  // Separate runs: what `init` prints must not end up in the JSON.
  await run(`terraform init --upgrade`, undefined, cwd, dataDir)
  return run(`terraform state pull`, undefined, cwd, dataDir)
}

type TerraformPlan = {
  /** Whether applying the plan would change anything. */
  applyable?: boolean
  output_changes?: Record<string, { actions: string[] }>
  resource_changes?: Array<{
    address: string
    /** The address the resource moves from. */
    previous_address?: string
    change: {
      importing?: unknown
      actions: string[]
      before?: Record<string, unknown> | null
      after?: Record<string, unknown> | null
    }
  }>
}

/** A plan and the file it is saved in, which only `applyPlan` needs. */
type SavedPlan = TerraformPlan & { file: string }

export { apply, applyPlan, plan, statePull }
export type { TerraformPlan }
