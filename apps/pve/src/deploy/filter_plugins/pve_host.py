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


def boot_config_missing(generated, wanted):
    """Return the `wanted` kernel parameters the generated boot config does not carry.

    `generated` is the text a boot loader actually boots from: /boot/grub/grub.cfg for
    GRUB (its `linux` lines) or the proxmox-boot-tool loader entries for systemd-boot
    (their `options` lines). Editing /etc/default/grub or /etc/kernel/cmdline changes
    nothing until that text is regenerated, so this is what decides whether to
    regenerate. A parameter counts as present only as a whole word on every normal
    boot line. Only Linux kernel entries count (the `linux` argument is a vmlinuz
    image); GRUB recovery entries (`single`) and non-kernel entries such as memtest86+
    never carry the default parameters and are ignored. No boot lines at all (or no text)
    means every parameter is missing.
    """
    by_keyword = {"linux": [], "options": []}
    for raw in (generated or "").splitlines():
        words = raw.split()
        keyword = "linux" if words[:1] in (["linux"], ["linuxefi"]) else words[0] if words[:1] == ["options"] else None
        if keyword == "linux" and len(words) > 1 and not words[1].rsplit("/", 1)[-1].startswith("vmlinuz"):
            keyword = None
        if keyword and len(words) > 1 and "single" not in words:
            by_keyword[keyword].append(set(words[1:]))
    # A systemd-boot entry has both: its `linux` line is the kernel path, `options` the command line.
    lines = by_keyword["options"] or by_keyword["linux"]
    if not lines:
        return list(wanted)
    return [word for word in wanted if any(word not in line for line in lines)]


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


GPU_IDLE_D3_PARAMETER = "vfio-pci.disable_idle_d3=1"
# PCI base class 06: bridges, which may share an IOMMU group with the card harmlessly.
PCI_BRIDGE_CLASS_PREFIX = "0x06"


def _slot(address):
    """"0000:01:00" for "0000:01:00.1": the functions of one card share a slot."""
    return address.rsplit(".", 1)[0]


def gpu_group_conflicts(state):
    """Return one sentence per IOMMU group the card shares with an unrelated device.

    `state` is the JSON that files/gpu-inspect.py prints. The other functions of the
    card (same slot) and PCI bridges are fine; any other member would be handed to
    the VM together with the card. A card with no IOMMU group (IOMMU off) has no
    conflicts to report: that is a separate check.
    """
    sentences = []
    reported = set()
    for function in (state or {}).get("functions", []):
        group = function.get("iommu_group")
        if not group or group in reported:
            continue
        strangers = [
            member
            for member in function.get("group_members", [])
            if _slot(member["bdf"]) != _slot(function["bdf"])
            and not member.get("class", "").startswith(PCI_BRIDGE_CLASS_PREFIX)
        ]
        if strangers:
            reported.add(group)
            listed = ", ".join(
                member.get("description") or member["bdf"] for member in strangers
            )
            sentences.append(
                f"{function['bdf']} shares IOMMU group {group} with {listed}."
            )
    return sentences


def _kernel_words(state):
    return ((state or {}).get("cmdline") or "").split()


def gpu_running_ready(state):
    """True when the running kernel already has the IOMMU on, the idle-D3 flag and the card bound.

    A host that is not ready needs the reboot, however the files on disk look.
    """
    functions = (state or {}).get("functions", [])
    return (
        bool(functions)
        and (state or {}).get("iommu_group_count", 0) > 0
        and GPU_IDLE_D3_PARAMETER in _kernel_words(state)
        and all(function.get("driver") == "vfio-pci" for function in functions)
    )


def gpu_state_report(state):
    """Return the lines that describe the running host to the operator, read-only."""
    state = state or {}
    groups = state.get("iommu_group_count", 0)
    lines = [
        f"Running kernel: {state.get('kernel_release') or 'unknown'}",
        f"Kernel command line: {state.get('cmdline') or 'unknown'}",
        f"IOMMU groups in the running kernel: {groups}"
        + ("" if groups else " (the IOMMU is off in the running kernel)"),
    ]
    for function in state.get("functions", []):
        label = function.get("description") or f"{function['bdf']} [{function['id']}]"
        reset = function.get("reset_method")
        lines.append(f"NVIDIA function {label}")
        lines.append(
            f"  driver: {function.get('driver') or 'none'}; "
            f"reset_method: {'none offered' if reset is None else reset or 'disabled (empty)'}; "
            f"IOMMU group: {function.get('iommu_group') or 'none'}"
        )
        for member in function.get("group_members", []):
            if member["bdf"] != function["bdf"]:
                lines.append(
                    f"  group member: {member.get('description') or member['bdf']}"
                    f" (driver: {member.get('driver') or 'none'})"
                )
    return lines


def gpu_checks(state):
    """Return the post-reboot checks as a list of {name, ok, detail}.

    Every check reads the running host, so a pass means the binding is live, not just
    configured. The same facts feed `gpu_state_report`.
    """
    state = state or {}
    functions = state.get("functions", [])
    words = _kernel_words(state)
    conflicts = gpu_group_conflicts(state)
    gpu_functions = [f for f in functions if f.get("kind") == "gpu"]
    checks = [
        {
            "name": "an NVIDIA device is installed",
            "ok": bool(functions),
            "detail": ", ".join(f["bdf"] + " [" + f["id"] + "]" for f in functions)
            or "no NVIDIA function in sysfs",
        },
        {
            "name": "the IOMMU is on",
            "ok": state.get("iommu_group_count", 0) > 0,
            "detail": f"{state.get('iommu_group_count', 0)} IOMMU groups",
        },
        {
            "name": f"the kernel command line has {GPU_IDLE_D3_PARAMETER}",
            "ok": GPU_IDLE_D3_PARAMETER in words,
            "detail": state.get("cmdline") or "no command line",
        },
        {
            "name": "the kernel command line has no iommu=pt",
            "ok": "iommu=pt" not in words,
            "detail": "RTX 50 cards are reported failing to start with iommu=pt",
        },
    ]
    for function in functions:
        driver = function.get("driver") or "none"
        checks.append(
            {
                "name": f"{function['bdf']} is bound to vfio-pci",
                "ok": driver == "vfio-pci",
                "detail": f"driver in use: {driver}",
            }
        )
    for function in functions:
        group = function.get("iommu_group")
        checks.append(
            {
                "name": f"{function['bdf']} is in an IOMMU group",
                "ok": bool(group),
                "detail": f"group {group}" if group else "no IOMMU group",
            }
        )
    checks.append(
        {
            "name": "the card shares its IOMMU group only with itself and bridges",
            "ok": not conflicts and any(f.get("iommu_group") for f in functions),
            "detail": " ".join(conflicts) or "no unrelated device in the group",
        }
    )
    for function in gpu_functions:
        reset = function.get("reset_method")
        checks.append(
            {
                "name": f"{function['bdf']} offers a reset method",
                "ok": bool(reset),
                "detail": f"reset_method: {reset}" if reset else "reset_method is missing or empty",
            }
        )
    return checks


def gpu_check_lines(checks):
    """Return the report lines for `gpu_checks`: a summary, then one PASS or FAIL line each."""
    passed = sum(1 for check in checks if check["ok"])
    lines = [f"{passed} of {len(checks)} checks passed"]
    for check in checks:
        lines.append(f"{'PASS' if check['ok'] else 'FAIL'} {check['name']} ({check['detail']})")
    return lines


def new_drive_answer(result):
    """What the program that finds the new drive printed (scripts/bin/home-ops-disk-sync-node.py), or nothing when that is no
    whole answer or the program failed after it. It ends with 1 when it stopped, and with 0 after any other answer."""
    try:
        answer = json.loads(result.get("stdout") or "{}")
    except ValueError:
        return {}
    return answer if isinstance(answer, dict) and result.get("rc") == int("stopped" in answer) else {}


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
            "boot_config_missing": boot_config_missing,
            "iommu_kernel_flag": iommu_kernel_flag,
            "pve_boot_loader": pve_boot_loader,
            "nvidia_pci_ids": nvidia_pci_ids,
            "gpu_group_conflicts": gpu_group_conflicts,
            "gpu_running_ready": gpu_running_ready,
            "gpu_state_report": gpu_state_report,
            "gpu_checks": gpu_checks,
            "gpu_check_lines": gpu_check_lines,
            "new_drive_answer": new_drive_answer,
            "redact": redact,
            "ifreload_check_passed": ifreload_check_passed,
        }
