import { logger } from "@ha/logger"
import { throwIfError } from "@ha/shell-utils"
import path from "path"
import sh from "shelljs"

const apply = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  const env = {}
  for (const [key, value] of Object.entries(vars ?? {})) {
    env[`TF_VAR_${key}`] = value.toString()
  }
  const terraformDataDir = path.resolve(
    dataDir ?? path.join(process.cwd(), ".terraform"),
  )
  env["TF_DATA_DIR"] = path.join(terraformDataDir, ".terraform")

  logger.info("Applying terraform")
  await throwIfError(
    sh.exec(
      `terraform init --upgrade && terraform plan --out=terraform.plan && terraform apply "terraform.plan"`,
      {
        async: true,
        silent: true,
        cwd: cwd ?? process.cwd(),
        env: {
          ...process.env,
          ...env,
        },
      },
    ),
  )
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

const run = (
  command: string,
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<string> =>
  throwIfError(
    sh.exec(command, {
      async: true,
      silent: true,
      cwd: cwd ?? process.cwd(),
      env: {
        ...process.env,
        ...environment(vars, dataDir),
      },
    }),
  )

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
    `terraform init --upgrade && terraform plan --out=terraform.plan`,
    vars,
    cwd,
    dataDir,
  )
  return JSON.parse(
    await run(`terraform show -json terraform.plan`, vars, cwd, dataDir),
  ) as TerraformPlan
}

/** Applies the `terraform.plan` that `plan` wrote, and nothing newer. */
const applyPlan = async (
  vars?: Record<string, any> | undefined,
  cwd?: string | undefined,
  dataDir?: string | undefined,
): Promise<void> => {
  logger.info("Applying the saved terraform plan")
  await run(`terraform apply "terraform.plan"`, vars, cwd, dataDir)
}

/**
 * The state as the configured backend holds it, as JSON. Empty when there is no state.
 * Nothing is changed.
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
