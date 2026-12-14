"""Checks of src/deployment/deploy.yml and the settings the project keeps in several places.

`--list-tasks` reads the playbook without running anything, so these check the order the
tasks depend on and that the admin password never reaches a task that could print it.
The consistency tests keep vm.ts, the playbooks' defaults and the Terraform file from
drifting apart. Skipped without `ansible-playbook`. Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import pathlib
import re
import shutil
import subprocess
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "deploy.yml"
ANSIBLE = shutil.which("ansible-playbook")
VM_TS = (APP / "scripts" / "vm.ts").read_text()


def vm_constant(name):
    match = re.search(rf"const {name} = ([^\n]+)", VM_TS)
    assert match, name
    return match.group(1).strip().strip('"')


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DeployTaskTests(unittest.TestCase):
    def names(self):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", str(PLAYBOOK)],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line]

    def test_tasks_run_in_dependency_order(self):
        names = self.names()
        wanted = [
            "Install the base packages",
            "Install the QEMU guest agent",
            "Make sure the admin user exists",
            "Set the admin password hash",
            "Install Tailscale",
            "Connect to the tailnet",
            "Install the desktop and xrdp",
            "Make xrdp listen on the loopback address only",
            "Enable LightDM and xrdp",
            "Download the Infinitary package",
            "Install the Infinitary package",
            "Say that devtools is skipped",
            "Clone devtools",
        ]
        positions = [names.index(next(n for n in names if n.endswith(w))) for w in wanted]
        self.assertEqual(positions, sorted(positions))

    def test_the_password_is_hashed_before_it_is_set_and_never_logged(self):
        text = (APP / "src" / "deployment" / "tasks" / "admin-user.yml").read_text()
        for name in ("Hash the admin password on the guest, from stdin", "Set the admin password hash", "Require the admin password"):
            block = text.split(name, 1)[1].split("\n- name:", 1)[0]
            self.assertIn("no_log: true", block, name)
        self.assertNotIn("echo", text)
        self.assertIn("-stdin", text)

    def test_the_tailscale_auth_key_never_reaches_a_command_line_or_a_log(self):
        text = (APP / "src" / "deployment" / "tasks" / "tailscale.yml").read_text()
        tasks = {block.split("\n", 1)[0]: block for block in text.split("- name: ")[1:]}
        for name in (
            "Work out whether the node needs joining",
            "Require the Tailscale auth key and a one-line value",
            "Write the auth key where only root can read it",
            "Connect to the tailnet",
            "Ask the daemon whether the node is connected",
        ):
            self.assertIn("no_log: true", tasks[name], name)
        # tailscale reads the key from a file; the key itself is never in the command.
        self.assertIn("--auth-key=file:", tasks["Connect to the tailnet"])
        self.assertNotIn("tailscale_auth_key", tasks["Connect to the tailnet"])
        self.assertIn('mode: "0600"', tasks["Write the auth key where only root can read it"])
        # Only a node that is not connected needs the key, and the file is always removed.
        self.assertIn("when: tailscale_join | bool", tasks["Join the tailnet"])
        self.assertIn("always:", text)
        self.assertIn("state: absent", tasks["Remove the auth key"])
        self.assertLess(text.index("always:"), text.index("Remove the auth key"))
        self.assertLess(text.index("Connect to the tailnet"), text.index("always:"))

    def test_tailscale_switches_on_nothing_beyond_the_join(self):
        text = (APP / "src" / "deployment" / "tasks" / "tailscale.yml").read_text()
        code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
        for flag in ("--ssh", "--advertise", "--accept-routes", "--exit-node"):
            self.assertNotIn(flag, code)

    def test_tailscale_installs_from_the_pinned_official_repository(self):
        text = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
        self.assertRegex(text, r"(?m)^tailscale_hostname: firstmate$")
        self.assertRegex(text, r"(?m)^tailscale_key_url: https://pkgs\.tailscale\.com/stable/ubuntu/noble\.noarmor\.gpg$")
        self.assertRegex(text, r"(?m)^tailscale_repo_url: https://pkgs\.tailscale\.com/stable/ubuntu$")
        self.assertRegex(text, r"(?m)^tailscale_key_sha256: [0-9a-f]{64}$")

    def test_the_password_never_appears_in_the_cloud_init_snippet(self):
        template = (APP / "src" / "provision" / "templates" / "cloud-init-user.yaml.j2").read_text()
        code = "\n".join(line for line in template.splitlines() if not line.lstrip().startswith("#"))
        self.assertNotIn("password", code.replace("lock_passwd", ""))
        self.assertNotIn("passwd:", code.replace("lock_passwd:", ""))
        self.assertIn("lock_passwd: true", code)

    def test_devtools_is_on_by_default(self):
        out = subprocess.run(
            [ANSIBLE.replace("ansible-playbook", "ansible"), "localhost", "--connection", "local",
             "--module-name", "debug", "--args", "msg={{ [devtools_enabled, devtools_profile] }}",
             "--extra-vars", "@" + str(APP / "src" / "deployment" / "vars" / "main.yml")],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        self.assertRegex(out, r'"msg": \[\s*true,\s*"personal"\s*\]')


class ConsistencyTests(unittest.TestCase):
    def test_the_vm_size_is_the_same_in_every_place(self):
        memory = vm_constant("memoryMiB")
        balloon = vm_constant("balloonMiB")
        disk = vm_constant("diskGiB")
        prepare = (APP / "src" / "provision" / "pve-prepare.yml").read_text()
        self.assertIn(f"memory_mib: {memory}", prepare)
        self.assertIn(f"balloon_mib: {balloon}", prepare)
        self.assertIn(f"disk_gib: {disk}", prepare)
        self.assertEqual((memory, balloon), ("49152", "24576"))

    def test_verify_expects_the_size_terraform_creates(self):
        vars_text = (APP / "src" / "deployment" / "vars" / "main.yml").read_text()
        self.assertIn(f"expected_cores: {vm_constant('cores')}", vars_text)
        self.assertIn(f"expected_disk_gib: {vm_constant('diskGiB')}", vars_text)

    def test_the_vm_id_and_name_are_the_ones_the_playbooks_default_to(self):
        prepare = (APP / "src" / "provision" / "pve-prepare.yml").read_text()
        self.assertIn(f'vm_id: "{vm_constant("vmId")}"', prepare)
        self.assertIn(f"vm_name: {vm_constant('vmName')}", prepare)

    def test_the_balloon_floor_and_ceiling_are_what_the_captain_decided(self):
        self.assertEqual(int(vm_constant("memoryMiB")), 48 * 1024)
        self.assertEqual(int(vm_constant("balloonMiB")), 24 * 1024)
        self.assertEqual(vm_constant("cores"), "32")

    def test_terraform_never_declares_a_password_variable_for_the_admin(self):
        text = (APP / "src" / "provision" / "provision.tf").read_text()
        self.assertNotIn("cipassword", text)
        self.assertNotRegex(text, r'variable "admin[A-Za-z]*Password"')

    def test_terraform_keeps_the_vm_from_being_destroyed(self):
        text = (APP / "src" / "provision" / "provision.tf").read_text()
        self.assertIn("prevent_destroy = true", text)


if __name__ == "__main__":
    unittest.main()
