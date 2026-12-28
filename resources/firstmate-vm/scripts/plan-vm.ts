import * as terraform from "@ha/terraform"

type Vars = Record<string, any>
type Plan = Awaited<ReturnType<typeof terraform.plan>>

const createsVm = (plan: Plan): boolean =>
  (plan.resource_changes ?? []).some(
    ({ change }) => change.actions.join() === "create",
  )

/**
 * Plans the VM, with the system disk of one that exists left out (`vmExists` in provision.tf):
 * then no apply of the plan can reach that disk, whatever became of it since. `applyPlan` needs
 * the `vars` this returns.
 *
 * `inState` says whether the state holds the VM. Terraform finds out only while it plans that
 * somebody deleted that VM in Proxmox. It then creates the VM again, and that one needs its disk.
 */
const planVm = async (
  vars: Vars,
  inState: boolean,
  provisionDir: string,
  terraformDataDir: string,
): Promise<{ plan: Plan; vars: Vars }> => {
  const planWith = async (vmExists: boolean) => {
    const all = { ...vars, vmExists }
    const plan = await terraform.plan(all, provisionDir, terraformDataDir)
    return { plan, vars: all }
  }
  if (!inState) return planWith(false)
  const planned = await planWith(true)
  if (!createsVm(planned.plan)) return planned

  const again = await planWith(false)
  if (!createsVm(again.plan)) {
    throw new Error(
      "The VM was missing in Proxmox and came back while Terraform planned. Nothing was changed. Run this again.",
    )
  }
  return again
}

export { planVm }
