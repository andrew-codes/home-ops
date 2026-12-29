import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { withPbsLogin } from "./pbs-login"

/** A value other than 0 or 1 stops the run: a mistyped check must not change the job. */
const checkOnly = (value: string | undefined): boolean => {
  if (value === undefined || value === "" || value === "0") return false
  if (value === "1") return true
  throw new Error("PBS_CHECK takes 1 (read and report only) or 0.")
}

/**
 * Sets the offsite prune job to keep the last 4 backups of each machine, and nothing else on the VM.
 * PBS_CHECK=1 only prints the setting and what a run would leave.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const check = checkOnly(process.env.PBS_CHECK)

  await withPbsLogin(configurationApi, ({ ip, vars, secretVars }) =>
    runPlaybook(
      path.join(__dirname, "offsite-prune.yml"),
      [ip],
      { ...vars, pbs_offsite_prune_check: check },
      undefined,
      secretVars,
    ),
  )
}

export default run
