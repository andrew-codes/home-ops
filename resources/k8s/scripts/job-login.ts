import { existingHostKeyArgs, jobLogin } from "@ha/ssh-public-keys"

/**
 * The extra vars that make a play sign in only to the host key a job of the reviewed list was
 * handed. None in every other run. runPlaybook turns host key checking off, so both are needed.
 */
const jobHostKeyVars = (host: string): Record<string, unknown> => {
  const job = jobLogin()
  if (!job) return {}
  return {
    ansible_host_key_checking: true,
    ansible_ssh_common_args: existingHostKeyArgs(host, job.knownHostsFile).join(
      " ",
    ),
  }
}

export { jobHostKeyVars }
