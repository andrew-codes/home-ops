import path from "path"
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { parseSshPublicKeyFields, savedHost } from "@ha/ssh-public-keys"

/**
 * The Windows account password (the playbook elevates with it and sets up
 * auto-login with it), the andrew account's password and the NUT monitor
 * password go to the play through runPlaybook's `secretVars`, in
 * ansible-playbook's environment rather than a file, never on a command line.
 * The authorized keys go the same way, so a key's comment may hold any
 * character. The other values are not secrets and go as extra vars.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const host = await savedHost(configurationApi, "gaming-pc")
  const user = await configurationApi.get("gaming-pc/user")
  const username = await configurationApi.get("gaming-pc/username")
  const password = await configurationApi.get("gaming-pc/password")
  const andrewPassword = await configurationApi.get("gaming-pc/andrew-password")
  // Each field holds one public key per line. Both are checked before the play
  // runs; a key both fields hold is written once.
  const authorizedKeys = parseSshPublicKeyFields([
    {
      field: "home-assistant/ssh-key-public",
      value: await configurationApi.get("home-assistant/ssh-key-public"),
    },
    {
      field: "dev/ssh-key/public",
      value: await configurationApi.get("dev/ssh-key/public"),
    },
  ])
  const nutMonitorUsername = await configurationApi.get("nut/monitor-username")
  const nutMonitorPassword = await configurationApi.get("nut/monitor-password")
  // Both monitor fields stay blank until the UPS is installed, and the
  // WinNUT-Client step is skipped until then. The step hands these values to
  // its script as environment variables, and Windows PowerShell drops a
  // variable set to an empty string, so a single blank one would reach the
  // script as "not set", at the end of the play.
  const nutClientEnabled =
    nutMonitorUsername !== "" || nutMonitorPassword !== ""
  let nutServerAddress = ""
  if (nutClientEnabled) {
    for (const [field, value, other] of [
      ["nut/monitor-username", nutMonitorUsername, "nut/monitor-password"],
      ["nut/monitor-password", nutMonitorPassword, "nut/monitor-username"],
    ]) {
      if (value === "") {
        throw new Error(
          `${field} is empty in 1Password, but ${other} is filled in. The WinNUT-Client step needs both, and the other hosts' NUT clients share this account: fill in ${field}, then run the deploy again. The deploy skips the step only while both are blank, as they are before the UPS is installed.`,
        )
      }
    }
    // The UPS (NUT) server is the TrueNAS box, see apps/truenas.
    nutServerAddress = await configurationApi.get("truenas/ip")
    if (nutServerAddress === "") {
      throw new Error(
        "truenas/ip is empty in 1Password. The WinNUT-Client step needs it to reach the NUT server: fill it in, then run the deploy again.",
      )
    }
  }
  // The cluster node scrapes the exporters this deploy installs, so the
  // firewall rules for their ports name this address and no other.
  const k8sNodeIp = await configurationApi.get("k8s/ip")

  // The games drive build (src/storage.ps1) can wipe disks, so both switches are
  // opt-in per run, read from the environment rather than stored anywhere:
  //   GAMING_PC_STORAGE_WIPE=true      allow wiping old partitions on the two drives
  //   GAMING_PC_STORAGE_REQUIRED=true  fail the deploy when the games drive is absent
  const storageWipe = process.env["GAMING_PC_STORAGE_WIPE"] === "true"
  const storageRequired = process.env["GAMING_PC_STORAGE_REQUIRED"] === "true"

  await runPlaybook(
    path.join(__dirname, "deploy.yml"),
    [host],
    {
      // Transport lives here, not in the playbook, so the playbook stays
      // connection agnostic. Ansible reaches Windows over the OpenSSH server that
      // ships with Windows; ansible_shell_type must match the host's DefaultShell
      // registry value, which the playbook pins to powershell.exe.
      ansible_user: username,
      ansible_connection: "ssh",
      ansible_shell_type: "powershell",
      ansible_port: 22,
      user,
      nut_server_address: nutServerAddress,
      nut_server_port: 3493,
      nut_ups_name: "ups",
      nut_battery_charge_floor: 30,
      nut_monitor_username: nutMonitorUsername,
      nut_client_enabled: nutClientEnabled,
      k8s_node_ip: k8sNodeIp,
      gaming_pc_storage_wipe: storageWipe,
      gaming_pc_storage_required: storageRequired,
    },
    undefined,
    {
      windows_password: password,
      andrew_password: andrewPassword,
      nut_monitor_password: nutMonitorPassword,
      authorized_ssh_keys: authorizedKeys,
    },
  )
}

export default run
