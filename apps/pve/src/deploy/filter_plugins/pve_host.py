"""Jinja filters for the pve playbooks.

The decisions that are easy to get wrong live here, as plain functions, so
`python3 -m unittest discover -s tests` checks them without a Proxmox host.
Ansible loads any module in `filter_plugins/` next to the playbook.
"""

import json
import re
import shlex

# The Proxmox VE series this automation is written and tested for.
PVE_SERIES_PATTERN = re.compile(r"pve-manager/(\d+)\.(\d+)")

NVIDIA_VENDOR_ID = "10de"
# [vendor:device] at the end of an `lspci -nn` line, for example "[10de:2c02]".
PCI_ID_PATTERN = re.compile(r"\[([0-9a-f]{4}):([0-9a-f]{4})\]")

IOMMU_FLAG_BY_CPU_VENDOR = {
    "GenuineIntel": "intel_iommu=on",
    "AuthenticAMD": "amd_iommu=on",
}


def pve_series(pveversion_output):
    """Return "9.3" for `pveversion` output that starts "pve-manager/9.3.1/...".

    Raises ValueError when the output has no pve-manager version, so a host that is
    not Proxmox VE fails loudly instead of matching nothing.
    """
    match = PVE_SERIES_PATTERN.search(pveversion_output or "")
    if not match:
        raise ValueError("no pve-manager version in the pveversion output")
    return f"{match.group(1)}.{match.group(2)}"


def pve_series_supported(pveversion_output, minimum_series):
    """True when the installed Proxmox VE series is `minimum_series` or newer.

    Compares major then minor numerically ("9.10" is newer than "9.3"), and only
    accepts the same major version, because a later major release (10.x) has not
    been tested with this automation.
    """
    installed_major, installed_minor = (int(p) for p in pve_series(pveversion_output).split("."))
    minimum_major, minimum_minor = (int(p) for p in minimum_series.split("."))
    return installed_major == minimum_major and installed_minor >= minimum_minor


def _parameter_name(word):
    return word.split("=", 1)[0]


def kernel_cmdline_with(current, wanted):
    """Add the `wanted` kernel parameters to the `current` command line.

    Keeps every existing word in order. A wanted parameter that is already there
    with the same name has its value replaced in place, and one that is missing
    is appended, so running it twice changes nothing. `wanted` is a list of
    words such as "quiet" or "vfio-pci.disable_idle_d3=1".
    """
    words = (current or "").split()
    for word in wanted:
        name = _parameter_name(word)
        for index, existing in enumerate(words):
            if _parameter_name(existing) == name:
                words[index] = word
                break
        else:
            words.append(word)
    return " ".join(words)


def iommu_kernel_flag(processor_facts):
    """Return the kernel flag that turns the IOMMU on for this CPU, or "".

    `processor_facts` is Ansible's `ansible_facts.processor`, a list such as
    [0, "GenuineIntel", "Intel(R) Core(TM) ...", ...]. An unknown vendor gives ""
    so the playbook adds nothing it cannot justify.
    """
    for entry in processor_facts or []:
        if entry in IOMMU_FLAG_BY_CPU_VENDOR:
            return IOMMU_FLAG_BY_CPU_VENDOR[entry]
    return ""


def pve_boot_loader(has_kernel_cmdline_file, boot_tool_status):
    """Return "systemd-boot" or "grub" for how this host chooses its kernel command line.

    A host booted by systemd-boot has /etc/kernel/cmdline and `proxmox-boot-tool
    status` reports it as configured with "uefi". Every other host, including a
    UEFI host with GRUB and a host where proxmox-boot-tool is not set up at all,
    reads /etc/default/grub.
    """
    if has_kernel_cmdline_file and "configured with: uefi" in (boot_tool_status or ""):
        return "systemd-boot"
    return "grub"


def nvidia_pci_ids(lspci_output):
    """Return the sorted, unique "vendor:device" ids of NVIDIA functions.

    `lspci_output` comes from `lspci -nn`. Only NVIDIA devices (vendor 10de) are
    kept: a card's GPU and its audio function both match, and nothing else does.
    The ids are read from the machine, never written into the repo.
    """
    ids = set()
    for line in (lspci_output or "").splitlines():
        match = None
        for candidate in PCI_ID_PATTERN.finditer(line):
            if candidate.group(1) == NVIDIA_VENDOR_ID:
                match = candidate
        if match:
            ids.add(f"{match.group(1)}:{match.group(2)}")
    return sorted(ids)


REDACTION = "***"
# A command's error text can run long; the first part holds the cause.
MAX_ERROR_LENGTH = 600


def _spellings(secret):
    """The forms a secret can take inside another program's error text."""
    forms = {secret, shlex.quote(secret), json.dumps(secret)[1:-1]}
    return sorted((f for f in forms if f), key=len, reverse=True)


def redact(text, secrets=(), names=()):
    """Return `text` with every secret and account name hidden, cut to a safe length.

    `secrets` (passwords) are replaced wherever they appear, in the raw, shell-quoted
    and JSON-escaped spellings. `names` (account names, which can be a short common
    word) are replaced only as whole words, so a user called "pve" does not turn
    "pvesm" into "***sm". Empty values are ignored. Use it to show a failing
    command's error without exposing the credentials it was given.
    """
    out = text or ""
    for secret in secrets or ():
        for form in _spellings(secret or ""):
            out = out.replace(form, REDACTION)
    for name in names or ():
        if name:
            out = re.sub(
                r"(?<![A-Za-z0-9_])" + re.escape(name) + r"(?![A-Za-z0-9_])",
                REDACTION,
                out,
            )
    out = " ".join(out.split())
    if len(out) > MAX_ERROR_LENGTH:
        out = out[:MAX_ERROR_LENGTH] + "..."
    return out


def ifreload_check_passed(rc, stdout, stderr):
    """True when `ifreload --all --syntax-check` found nothing wrong.

    ifupdown2 exits 1 for a warning too. The stock Proxmox VE installer writes
    `bridge-fd 0`, which it reports as `warning: vmbr0: bridge-fd: value of out
    range "0": valid attribute range: 2-255`, so a normal host fails the check on a
    warning alone. A nonzero exit counts as passed only when stderr holds at least
    one line and every non-empty line starts with "warning:", and stdout has no
    error text. Anything else, including a nonzero exit with no output at all, fails.
    """
    if int(rc) == 0:
        return True
    if re.search(r"\berror\b", stdout or "", re.IGNORECASE):
        return False
    lines = [line.strip() for line in (stderr or "").splitlines() if line.strip()]
    return bool(lines) and all(line.startswith("warning:") for line in lines)


class FilterModule:
    def filters(self):
        return {
            "pve_series": pve_series,
            "pve_series_supported": pve_series_supported,
            "kernel_cmdline_with": kernel_cmdline_with,
            "iommu_kernel_flag": iommu_kernel_flag,
            "pve_boot_loader": pve_boot_loader,
            "nvidia_pci_ids": nvidia_pci_ids,
            "redact": redact,
            "ifreload_check_passed": ifreload_check_passed,
        }
