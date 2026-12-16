import fs from "fs/promises"
import path from "path"
import sh from "shelljs"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { throwIfError } from "@ha/shell-utils"
import { parseSshPublicKeyFields } from "@ha/ssh-public-keys"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  sh.env["ANSIBLE_HOST_KEY_CHECKING"] = "False"
  sh.env["OBJC_DISABLE_INITIALIZE_FORK_SAFETY"] = "YES"
  const ip = await configurationApi.get("gaming-pc/ip")
  const user = await configurationApi.get("gaming-pc/user")
  const username = await configurationApi.get("gaming-pc/username")
  const password = await configurationApi.get("gaming-pc/password")
  const andrewPassword = await configurationApi.get("gaming-pc/andrew-password")
  // Each field holds one public key per line. Both are checked before the first
  // file is written; a key both fields hold is written once.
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
  // The UPS (NUT) server is the TrueNAS box, see apps/truenas.
  const nutServerAddress = await configurationApi.get("truenas/ip")
  // The cluster node scrapes the exporters this deploy installs, so the
  // firewall rules for their ports name this address and no other.
  const k8sNodeIp = await configurationApi.get("k8s/ip")

  // The games drive build (src/storage.ps1) can wipe disks, so both switches are
  // opt-in per run, read from the environment rather than stored anywhere:
  //   GAMING_PC_STORAGE_WIPE=true      allow wiping old partitions on the two drives
  //   GAMING_PC_STORAGE_REQUIRED=true  fail the deploy when the games drive is absent
  const storageWipe = process.env["GAMING_PC_STORAGE_WIPE"] === "true"
  const storageRequired = process.env["GAMING_PC_STORAGE_REQUIRED"] === "true"

  await fs.mkdir(path.join(__dirname, "..", ".secrets"), { recursive: true })

  // Transport lives here, not in the playbook, so the playbook stays connection
  // agnostic. Ansible reaches Windows over the OpenSSH server that ships with
  // Windows; ansible_shell_type must match the host's DefaultShell registry
  // value, which the playbook pins to powershell.exe.
  await fs.writeFile(
    path.join(__dirname, "..", ".secrets", "hosts.yml"),
    `all:
  vars:
    ansible_user: ${username}
    ansible_connection: ssh
    ansible_shell_type: powershell
    ansible_port: 22
  hosts:
    ${ip}:
`,
    "utf8",
  )
  // The Windows account password is no longer the transport credential, but the
  // playbook still needs it to elevate (become/runas) and to configure
  // auto-login, so it is passed as a plain play variable.
  await fs.writeFile(
    path.join(__dirname, "..", ".secrets", "ansible-secrets.yml"),
    `---
user: ${JSON.stringify(user)}
andrew_password: ${JSON.stringify(andrewPassword)}
windows_password: ${JSON.stringify(password)}
nut_server_address: ${JSON.stringify(nutServerAddress)}
nut_server_port: 3493
nut_ups_name: "ups"
nut_battery_charge_floor: 30
nut_monitor_username: ${JSON.stringify(nutMonitorUsername)}
nut_monitor_password: ${JSON.stringify(nutMonitorPassword)}
k8s_node_ip: ${JSON.stringify(k8sNodeIp)}
gaming_pc_storage_wipe: ${storageWipe}
gaming_pc_storage_required: ${storageRequired}
`,
    "utf8",
  )
  await fs.writeFile(
    path.join(__dirname, "..", ".secrets", "authorized_keys"),
    `${authorizedKeys.join("\n")}\n`,
    "utf8",
  )

  await throwIfError(
    sh.exec(
      `ansible-playbook ${path.join(__dirname, "deploy.yml")} -i ${path.join(
        __dirname,
        "..",
        ".secrets",
        "hosts.yml",
      )};`,
      { silent: false },
    ),
  )
}

export default run
