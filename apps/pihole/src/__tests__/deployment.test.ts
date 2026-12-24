import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const playbook = path.join(__dirname, "..", "deployment", "index.yml")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Options = {
  // what the host has before the run
  host: "fresh" | "installed" | "half-installed"
  // the state of the pihole-FTL service before the run
  ftl?: { active: boolean; enabled: boolean }
  // /etc/os-release of the host
  os?: { id: string; versionId: string }
  // a command that fails, as `pihole <arg>` or `sqlite3`
  failing?: "gravity" | "sqlite3" | "install"
  // when the failing command also kills pihole-FTL, the worst case
  failingStopsFtl?: boolean
  // the SELECT changes() of the block list insert: a list was added
  newBlocklists?: boolean
  // the SELECT changes() of the allowlist insert: an entry was added
  newAllowlist?: boolean
  // FTL settings the host already has
  ftlSettings?: Record<string, string>
  // pihole-FTL prints "key = value" lines instead of the bare value
  ftlPrintsPairs?: boolean
  // an FTL setting whose write pihole-FTL rejects, like an invalid value
  ftlRejects?: string
  // extra vars of the caller
  vars?: Record<string, unknown>
}

type Result = {
  status: number | null
  output: string
  // every call the stand-in commands saw, in order
  calls: string[]
  setupVars: string | undefined
  ftl: { active: boolean; enabled: boolean }
  configDir: string
  installerDir: string
  installerRan: () => boolean
}

const originalSetupVars = "PIHOLE_INTERFACE=eth0\nQUERY_LOGGING=true\n"

// Runs the whole play (index.yml's tasks) against stand-in commands that keep
// their state in files, so a start or an install behaves like the host. The
// play's own paths and ports are variables, so nothing here touches /etc. It
// needs ansible-playbook. The apt and sshd tasks are tagged `os` and skipped.
const runPlay = (options: Options): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihole-deploy-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  const commands = path.join(dir, "commands")
  const state = path.join(dir, "state")
  const configDir = path.join(dir, "etc-pihole")
  const installerDir = path.join(dir, "etc-pi-hole")
  const installerRepo = path.join(dir, "installer-src")
  const log = path.join(dir, "calls.log")
  ;[bin, commands, state, configDir].forEach((d) => fs.mkdirSync(d))
  fs.writeFileSync(log, "")

  const write = (file: string, body: string) =>
    fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 })

  // Ansible's git module splits its git path at spaces, so a git that lives in a
  // folder with one (Infinitary's own, under Application Support) fails. Put a git
  // on `bin`, which is first on the PATH, that hands over to the real one. The real
  // path travels in the environment, so no quoting of it is needed.
  const found = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" })
  const realGit = found.stdout.trim()
  if (found.status !== 0 || !realGit) throw new Error("git is not installed")
  write(path.join(bin, "git"), `exec "$PIHOLE_TEST_REAL_GIT" "$@"\n`)

  // The Pi-hole commands, in `commands`. A host that has Pi-hole has them on
  // its PATH (in `bin`); the installer stand-in copies them there.
  write(
    path.join(commands, "pihole"),
    `echo "pihole $1" >> '${log}'
case "$1" in
  -g) ${
    options.failing === "gravity"
      ? `echo "gravity failed" >&2; ${options.failingStopsFtl ? `rm -f '${state}/active';` : ""} exit 1`
      : "exit 0"
  } ;;
  setpassword) [ -n "$PIHOLE_PASSWORD" ] || exit 1 ;;
esac
exit 0
`,
  )
  // pihole-FTL --config <key> [value]: reads and writes a settings file. Like
  // the real one it only sets leaf keys: Pi-hole v6 has dns.domain.name, and
  // dns.domain is the table that holds it. Reading a table prints one
  // "key = value" line per setting in it; setting one fails.
  write(
    path.join(commands, "pihole-FTL"),
    `echo "pihole-FTL $*" >> '${log}'
[ "$1" = --config ] || exit 0
key=$2
if [ $# -ge 3 ]; then
  grep -q "^$key=" '${state}/settings' || { echo "Unknown config option: $key" >&2; exit 2; }
  ${options.ftlRejects ? `[ "$key" != '${options.ftlRejects}' ] || { echo "Invalid value for $key: $3" >&2; exit 3; }` : ":"}
  grep -v "^$key=" '${state}/settings' > '${state}/settings.new'
  echo "$key=$3" >> '${state}/settings.new'
  mv '${state}/settings.new' '${state}/settings'
elif grep -q "^$key=" '${state}/settings'; then
  ${options.ftlPrintsPairs ? `echo "$key = $(grep "^$key=" '${state}/settings' | cut -d= -f2-)"` : `grep "^$key=" '${state}/settings' | cut -d= -f2-`}
elif grep -q "^$key\\." '${state}/settings'; then
  grep "^$key\\." '${state}/settings' | sed 's/=/ = /'
else
  echo "Unknown config option: $key" >&2; exit 2
fi
`,
  )
  fs.writeFileSync(
    path.join(state, "settings"),
    Object.entries({
      "misc.etc_dnsmasq_d": "false",
      "dns.domain.name": "lan",
      "ntp.sync.active": "true",
      ...options.ftlSettings,
    })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
  )

  const install = (...names: string[]) =>
    names.forEach((n) =>
      fs.copyFileSync(path.join(commands, n), path.join(bin, n)),
    )
  const ftl = options.ftl ?? { active: true, enabled: true }
  if (options.host === "installed") {
    install("pihole", "pihole-FTL")
    fs.writeFileSync(path.join(configDir, "pihole.toml"), "# pihole\n")
    fs.writeFileSync(path.join(configDir, "setupVars.conf"), originalSetupVars)
    if (ftl.active) fs.writeFileSync(path.join(state, "active"), "")
    if (ftl.enabled) fs.writeFileSync(path.join(state, "enabled"), "")
  }
  // the pihole command without FTL
  if (options.host === "half-installed") install("pihole")

  // systemd: the unit's state is two files. Answers what the systemd module
  // asks of systemctl.
  write(
    path.join(bin, "systemctl"),
    `echo "systemctl $*" >> '${log}'
unit=""
for a in "$@"; do case "$a" in *.service) unit=$a ;; esac; done
case "$1" in
  show)
    active=inactive; sub=dead; [ -e '${state}/active' ] && { active=active; sub=running; }
    enabled=disabled; [ -e '${state}/enabled' ] && enabled=enabled
    printf 'Id=%s\\nLoadState=loaded\\nActiveState=%s\\nSubState=%s\\nUnitFileState=%s\\nFragmentPath=/lib/systemd/system/%s\\nMainPID=1\\nNames=%s\\nDescription=Pi-hole\\n' "$unit" "$active" "$sub" "$enabled" "$unit" "$unit" ;;
  is-enabled) [ -e '${state}/enabled' ] && { echo enabled; exit 0; }; echo disabled; exit 1 ;;
  is-active) [ -e '${state}/active' ] && { echo active; exit 0; }; echo inactive; exit 3 ;;
  start|restart) touch '${state}/active' ;;
  stop) rm -f '${state}/active' ;;
  enable) touch '${state}/enabled' ;;
  disable) rm -f '${state}/enabled' ;;
esac
exit 0
`,
  )
  // sqlite3 prints what `SELECT changes()` would: 1 for a block list it added
  write(
    path.join(bin, "sqlite3"),
    `echo "sqlite3 $*" >> '${log}'
${options.failing === "sqlite3" ? 'echo "database is locked" >&2; exit 1' : `case "$*" in *domainlist*) echo ${options.newAllowlist ? 1 : 0} ;; *) echo ${options.newBlocklists ? 1 : 0} ;; esac`}
`,
  )

  // The installer is a git repository, as the play clones it. Its stand-in
  // logs, and leaves a working Pi-hole behind.
  fs.mkdirSync(path.join(installerRepo, "automated install"), {
    recursive: true,
  })
  write(
    path.join(installerRepo, "automated install", "basic-install.sh"),
    `echo "basic-install.sh $* skip=\${PIHOLE_SKIP_OS_CHECK:-unset}" >> '${log}'
${options.failing === "install" ? 'echo "Error: Unable to install Pi-hole dependency package." >&2; exit 1' : ""}
cp '${commands}/pihole' '${commands}/pihole-FTL' '${bin}/'
touch '${state}/active' '${state}/enabled'
`,
  )
  // Signing is off: git settings that sign commits or tags can have no key for a
  // temporary folder, and then the repository has no v6.0.4 tag to check out.
  const git = (...args: string[]) =>
    spawnSync(
      "git",
      [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "tag.gpgSign=false",
        ...args,
      ],
      { cwd: installerRepo, encoding: "utf8" },
    )
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-qm", "installer")
  git("tag", "v6.0.4")

  const osInfo = options.os ?? { id: "debian", versionId: "12" }
  const osRelease = path.join(dir, "os-release")
  fs.writeFileSync(
    osRelease,
    `PRETTY_NAME="x"\nID=${osInfo.id}\nVERSION_ID="${osInfo.versionId}"\n`,
  )

  // The DNS and web ports: something listening on both, like pihole-FTL.
  const dnsPort = freePort()
  const webPort = freePort()
  fs.writeFileSync(
    path.join(dir, "listener.py"),
    `import os, socket, sys, time
if os.fork():
    raise SystemExit
os.setsid()
null = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2):
    os.dup2(null, fd)
socks = []
for p in sys.argv[1:]:
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", int(p)))
    s.listen(5)
    socks.append(s)
time.sleep(60)
`,
  )
  const listener = spawnSync(
    "python3",
    ["-I", path.join(dir, "listener.py"), String(dnsPort), String(webPort)],
    { encoding: "utf8" },
  )
  expect(listener.status).toBe(0)

  // Reuse the real play by running it against localhost.
  const play = fs
    .readFileSync(playbook, "utf8")
    .replace("connection: ssh", "connection: local")
    .replace("hosts: all", "hosts: localhost")
    // the test does not run as root, so it cannot chown
    .replace(/^\s*owner: root\n/m, "")
  const realPlaybook = path.join(dir, "real.yml")
  fs.writeFileSync(realPlaybook, play)
  const vars = {
    pihole_password: "hunter2",
    ansible_host: "10.2.0.131",
    ansible_become: false,
    pihole_installer_repo: installerRepo,
    pihole_installer_dir: installerDir,
    pihole_config_dir: configDir,
    pihole_os_release_file: osRelease,
    pihole_dns_port: dnsPort,
    pihole_web_port: webPort,
    pihole_settle_seconds: 0,
    pihole_gravity_poll_seconds: 1,
    ...options.vars,
  }
  const result = spawnSync(
    "ansible-playbook",
    [
      realPlaybook,
      "--inventory",
      "localhost,",
      "--skip-tags",
      "os",
      "--extra-vars",
      JSON.stringify(vars),
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        PIHOLE_TEST_REAL_GIT: realGit,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    },
  )
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
  const setupVarsPath = path.join(configDir, "setupVars.conf")
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
    setupVars: fs.existsSync(setupVarsPath)
      ? fs.readFileSync(setupVarsPath, "utf8")
      : undefined,
    ftl: {
      active: fs.existsSync(path.join(state, "active")),
      enabled: fs.existsSync(path.join(state, "enabled")),
    },
    configDir,
    installerDir,
    installerRan: () => calls.some((c) => c.startsWith("basic-install.sh")),
  }
}

const freePort = (): number => {
  const out = spawnSync("python3", [
    "-I",
    "-c",
    "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1])",
  ])
  return Number(String(out.stdout).trim())
}

const stopsFtl = (calls: string[]) =>
  calls.filter((c) => /^systemctl .*\b(stop|disable|restart)\b/.test(c))

describe("a host that already has a working Pi-hole", () => {
  it("never runs the installer or touches setupVars.conf", () => {
    const result = runPlay({ host: "installed" })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.output).toContain("Pi-hole is already installed")
    expect(result.installerRan()).toBe(false)
    expect(result.setupVars).toBe(originalSetupVars)
    // the installer's source is not even cloned
    expect(fs.existsSync(result.installerDir)).toBe(false)
    expect(
      fs.readdirSync(result.configDir).filter((f) => f.includes("setupVars")),
    ).toEqual(["setupVars.conf"])
  })

  it("never stops, disables or restarts pihole-FTL", () => {
    const result = runPlay({ host: "installed" })

    expect(result.status).toBe(0)
    expect(stopsFtl(result.calls)).toEqual([])
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it("does not rewrite FTL settings it already has, or run gravity", () => {
    const result = runPlay({
      host: "installed",
      ftlSettings: {
        "misc.etc_dnsmasq_d": "true",
        "dns.domain.name": "",
        "ntp.sync.active": "false",
      },
      vars: { pihole_dns_domain: "" },
    })

    expect(result.status).toBe(0)
    expect(
      result.calls.filter((c) => /pihole-FTL --config \S+ /.test(c)),
    ).toEqual([])
  })

  it("leaves the host's DNS domain alone unless pihole_dns_domain is given", () => {
    const result = runPlay({ host: "installed" })

    expect(result.status).toBe(0)
    expect(result.calls.some((c) => c.includes("dns.domain"))).toBe(false)
    expect(result.calls).toContain("pihole-FTL --config ntp.sync.active false")
  })

  it("sets the DNS domain, even to nothing, when pihole_dns_domain is given", () => {
    const empty = runPlay({
      host: "installed",
      vars: { pihole_dns_domain: "" },
    })
    expect(empty.status).toBe(0)
    expect(empty.calls).toContain("pihole-FTL --config dns.domain.name ")

    const named = runPlay({
      host: "installed",
      vars: { pihole_dns_domain: "home.arpa" },
    })
    expect(named.status).toBe(0)
    expect(named.calls).toContain(
      "pihole-FTL --config dns.domain.name home.arpa",
    )
  })

  it("reads the value out of a key = value line", () => {
    const result = runPlay({
      host: "installed",
      ftlPrintsPairs: true,
      ftlSettings: {
        "misc.etc_dnsmasq_d": "true",
        "dns.domain.name": "",
        "ntp.sync.active": "false",
      },
      vars: { pihole_dns_domain: "" },
    })

    expect(result.status).toBe(0)
    expect(
      result.calls.filter((c) => /pihole-FTL --config \S+ /.test(c)),
    ).toEqual([])
  })

  it("sets only the FTL settings that differ", () => {
    const result = runPlay({
      host: "installed",
      ftlSettings: { "misc.etc_dnsmasq_d": "true" },
    })

    expect(result.status).toBe(0)
    const sets = result.calls.filter((c) =>
      /^pihole-FTL --config \S+ ./.test(c),
    )
    expect(sets).toEqual(["pihole-FTL --config ntp.sync.active false"])
  })

  it("sets a differing DNS domain through its leaf key, not the dns.domain table", () => {
    const result = runPlay({
      host: "installed",
      vars: { pihole_dns_domain: "" },
    })

    expect(result.status).toBe(0)
    expect(result.calls).toContain("pihole-FTL --config dns.domain.name ")
    expect(result.calls.some((c) => /--config dns\.domain( |$)/.test(c))).toBe(
      false,
    )
  })

  it("names the key and prints FTL's own error when a setting is rejected", () => {
    const result = runPlay({
      host: "installed",
      ftlRejects: "ntp.sync.active",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Set the FTL settings that differ")
    expect(result.output).toContain("ntp.sync.active")
    // the play's own failure message carries the key and FTL's stderr
    expect(result.output).toMatch(
      /the step "Set the FTL settings that differ" failed:[^\n]*ntp\.sync\.active: Invalid value for ntp\.sync\.active: false \(exit code 3\)/,
    )
    expect(result.output).toContain(
      "pihole-FTL was left enabled and running, and port",
    )
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it("names the key and prints FTL's own error when a setting cannot be read", () => {
    const result = runPlay({
      host: "installed",
      ftlSettings: { "ntp.sync.active": "false" },
      vars: {
        pihole_ftl_settings: [{ key: "dns.nonesuch", value: "x" }],
      },
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Read the FTL settings this play owns")
    expect(result.output).toMatch(
      /the step "Read the FTL settings this play owns" failed:[^\n]*dns\.nonesuch: Unknown config option: dns\.nonesuch \(exit code 2\)/,
    )
  })

  it("brings pihole-FTL back when it was left stopped and disabled", () => {
    const result = runPlay({
      host: "installed",
      ftl: { active: false, enabled: false },
    })

    expect(result.status).toBe(0)
    expect(result.ftl).toEqual({ active: true, enabled: true })
    expect(result.installerRan()).toBe(false)
    expect(result.setupVars).toBe(originalSetupVars)
  })

  it("applies the password without putting it in the output", () => {
    const result = runPlay({ host: "installed" })

    expect(result.calls).toContain("pihole setpassword")
    expect(result.output).not.toContain("hunter2")
  })

  it("is fine on Debian 13: nothing to install, nothing to skip", () => {
    const result = runPlay({
      host: "installed",
      os: { id: "debian", versionId: "13" },
    })

    expect(result.status).toBe(0)
    expect(result.installerRan()).toBe(false)
  })

  it("leaves pihole-FTL enabled and running when a step fails", () => {
    const result = runPlay({
      host: "installed",
      failing: "gravity",
      failingStopsFtl: true,
      // an added block list makes the play run gravity
      newBlocklists: true,
    })

    expect(result.status).not.toBe(0)
    expect(result.calls).toContain("pihole -g")
    expect(result.output).toContain(
      "pihole-FTL was left enabled and running, and port",
    )
    expect(result.ftl).toEqual({ active: true, enabled: true })
    expect(result.installerRan()).toBe(false)
    expect(result.setupVars).toBe(originalSetupVars)
  })

  it("leaves pihole-FTL running when the block list database fails", () => {
    const result = runPlay({ host: "installed", failing: "sqlite3" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("database is locked")
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it("allows oauth.posthog.com as an exact allow entry, and reloads without gravity", () => {
    const result = runPlay({ host: "installed", newAllowlist: true })

    expect(result.status).toBe(0)
    const insert = result.calls.find((c) => c.includes("INTO domainlist"))
    expect(insert).toContain("VALUES (0, 'oauth.posthog.com', 1,")
    expect(result.calls).toContain("pihole reloaddns")
    expect(result.calls).not.toContain("pihole -g")
  })

  it("leaves Pi-hole alone when the allowlist is already there", () => {
    const result = runPlay({
      host: "installed",
      ftlSettings: {
        "misc.etc_dnsmasq_d": "true",
        "dns.domain": "",
        "ntp.sync.active": "false",
      },
    })

    expect(result.status).toBe(0)
    expect(result.calls).not.toContain("pihole reloaddns")
  })

  it("does not run the installer unless a reinstall is asked for", () => {
    const result = runPlay({
      host: "installed",
      vars: { pihole_reinstall: "no" },
    })

    expect(result.installerRan()).toBe(false)
  })

  it("reinstalls only when asked, and backs setupVars.conf up first", () => {
    const result = runPlay({
      host: "installed",
      vars: { pihole_reinstall: true },
    })

    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=unset")
    expect(result.calls).toContain(
      "basic-install.sh --unattended --reconfigure skip=unset",
    )
    expect(result.setupVars).toContain("IPV4_ADDRESS=10.2.0.131/8")
    const backups = fs
      .readdirSync(result.configDir)
      .filter((f) => /^setupVars\.conf\..*~$/.test(f))
    expect(backups).toHaveLength(1)
    expect(
      fs.readFileSync(path.join(result.configDir, backups[0]), "utf8"),
    ).toBe(originalSetupVars)
  })

  it("leaves pihole-FTL running when a reinstall fails", () => {
    const result = runPlay({
      host: "installed",
      vars: { pihole_reinstall: true },
      failing: "install",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Unable to install Pi-hole dependency")
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })
})

describe("a fresh host", () => {
  it("installs Pi-hole, writing setupVars.conf first", () => {
    const result = runPlay({ host: "fresh" })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=unset")
    expect(result.setupVars).toContain("IPV4_ADDRESS=10.2.0.131/8")
    expect(result.setupVars).toContain("PIHOLE_DNS_1=1.1.1.1")
    expect(result.calls).toContain("pihole -g")
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it("does not use the deprecated top-level facts", () => {
    const result = runPlay({ host: "fresh" })

    expect(result.output).not.toContain("INJECT_FACTS_AS_VARS")
    expect(result.output).not.toMatch(/\[DEPRECATION WARNING\]/)
  })

  it("stops before touching anything on Debian 13 unless the skip is allowed", () => {
    const result = runPlay({
      host: "fresh",
      os: { id: "debian", versionId: "13" },
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("pihole_skip_os_check")
    expect(result.output).toContain("Debian 13")
    expect(result.installerRan()).toBe(false)
    expect(result.setupVars).toBeUndefined()
  })

  it("skips the installer's OS check on Debian 13 when allowed", () => {
    const result = runPlay({
      host: "fresh",
      os: { id: "debian", versionId: "13" },
      vars: { pihole_skip_os_check: true },
    })

    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=true")
    expect(result.calls).toContain(
      "basic-install.sh --unattended --reconfigure skip=true",
    )
  })

  it("keeps the installer's OS check on Debian 12 even when the skip is set", () => {
    const result = runPlay({
      host: "fresh",
      os: { id: "debian", versionId: "12" },
      vars: { pihole_skip_os_check: true },
    })

    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=unset")
  })

  it("stops on an OS the play cannot install on", () => {
    const result = runPlay({
      host: "fresh",
      os: { id: "alpine", versionId: "3.21" },
      vars: { pihole_skip_os_check: true },
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("needs Debian")
    expect(result.installerRan()).toBe(false)
  })

  it("reports a failed install, and there is no DNS to protect", () => {
    const result = runPlay({ host: "fresh", failing: "install" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Unable to install Pi-hole dependency")
    expect(result.output).toContain("no working Pi-hole before this run")
  })
})

describe("a half installed host", () => {
  it("stops and changes nothing", () => {
    const result = runPlay({ host: "half-installed" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Pi-hole is half installed")
    expect(result.output).toContain("pihole_reinstall=true")
    expect(result.installerRan()).toBe(false)
    expect(result.setupVars).toBeUndefined()
    expect(stopsFtl(result.calls)).toEqual([])
  })
})
