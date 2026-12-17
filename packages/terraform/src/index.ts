import { onePasswordConfiguration } from "@ha/configuration-1password"
import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import path from "path"
import sh from "shelljs"

/**
 * Where every project keeps its Terraform state: one private Backblaze B2 bucket,
 * reached through Terraform's `s3` backend. Each project's provision.tf names its own
 * key in it. The bucket and the application key come from the `terraform-state` item
 * in 1Password, so every clone reads the same states.
 */
type Backend = { initCommand: string; env: Record<string, string> }

const readBackend = async (): Promise<Backend> => {
  const read = async (
    name:
      | "terraform-state/bucket"
      | "terraform-state/s3-url"
      | "terraform-state/key-id"
      | "terraform-state/application-key",
  ): Promise<string> => {
    const value = (await onePasswordConfiguration.get(name))?.trim()
    if (!value) {
      throw new Error(
        `Configuration value not found, ${name}. The Terraform states live in the 1Password item terraform-state.`,
      )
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
  const region = new URL(s3Url).hostname.split(".")[1]
  if (!region) {
    throw new Error(
      "terraform-state/s3-url must be the bucket's S3 endpoint, such as https://s3.us-west-004.backblazeb2.com.",
    )
  }
  return {
    // -input=false: a clone with a leftover local state would otherwise ask whether to
    // copy it over the shared one, and answering yes would overwrite the good state.
    initCommand: `terraform init --upgrade -input=false -backend-config="bucket=${bucket}"`,
    env: {
      AWS_ACCESS_KEY_ID: await read("terraform-state/key-id"),
      AWS_SECRET_ACCESS_KEY: await read("terraform-state/application-key"),
      AWS_ENDPOINT_URL_S3: s3Url,
      AWS_REGION: region,
      // Without it Backblaze answers every write with 501. `skip_s3_checksum` in the
      // backend block alone is not enough.
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
    },
  }
}

// One read of the four 1Password fields per process: a plan runs Terraform several times.
let backendRead: Promise<Backend> | undefined
const backend = (): Promise<Backend> => {
  backendRead ??= readBackend().catch((error) => {
    backendRead = undefined
    throw error
  })
  return backendRead
}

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

const run = async (
  command: (initCommand: string) => string,
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<string> => {
  const { initCommand, env } = await backend()
  return throwIfError(
    sh.exec(command(initCommand), {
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
}

const apply = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  logger.info("Applying terraform")
  await run(
    (init) =>
      `${init} && terraform plan --out=terraform.plan && terraform apply "terraform.plan"`,
    vars,
    cwd,
    dataDir,
  )
}

/**
 * Plans without applying: initialises, writes `terraform.plan` and returns the plan as
 * `terraform show -json` prints it, so the caller can refuse a plan that destroys
 * anything before `applyPlan` runs it. Nothing is changed.
 */
const plan = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<TerraformPlan> => {
  logger.info("Planning terraform")
  await run(
    (init) => `${init} && terraform plan --out=terraform.plan`,
    vars,
    cwd,
    dataDir,
  )
  return JSON.parse(
    await run(() => `terraform show -json terraform.plan`, vars, cwd, dataDir),
  ) as TerraformPlan
}

/** Applies the `terraform.plan` that `plan` wrote, and nothing newer. */
const applyPlan = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  logger.info("Applying the saved terraform plan")
  await run(() => `terraform apply "terraform.plan"`, vars, cwd, dataDir)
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
  await run((init) => init, undefined, cwd, dataDir)
  return run(() => `terraform state pull`, undefined, cwd, dataDir)
}

type TerraformPlan = {
  resource_changes?: Array<{
    address: string
    change: {
      actions: string[]
      before?: Record<string, unknown> | null
      after?: Record<string, unknown> | null
    }
  }>
}

export { apply, applyPlan, plan, statePull }
export type { TerraformPlan }
