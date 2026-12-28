import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, stringify } from "yaml"
import { buildDnsHosts } from "../dns-hosts"

const deployment = path.join(__dirname, "..", "deployment")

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
  // FTL settings the host already has, as pihole-FTL prints them
  ftlSettings?: Record<string, string>
  // a setupVars.conf an earlier failed run left behind
  leftoverSetupVars?: boolean
  // pihole-FTL prints "key = value" lines instead of the bare value
  ftlPrintsPairs?: boolean
  // an FTL setting whose write pihole-FTL rejects, like an invalid value
  ftlRejects?: string
  // an FTL setting that pihole-FTL drops again after a write was read back once,
  // and for how many writes
  ftlDrops?: { key: string; writes: number }
  // how many times the running Pi-hole gives no answer about its settings
  ftlNotReady?: number
  // an FTL setting the running Pi-hole never takes from its settings file
  ftlIgnores?: string
  // the web password the host has; none when left out
  webPassword?: string
  // `pihole setpassword` exits 0 and changes nothing
  passwordDropped?: boolean
  // extra vars of the caller
  vars?: Record<string, unknown>
}

type Result = {
  status: number | null
  output: string
  // every call the stand-in commands saw, in order
  calls: string[]
  setupVars: string | undefined
  // the FTL settings after the run, as pihole-FTL prints them
  settings: Record<string, string>
  ftl: { active: boolean; enabled: boolean }
  configDir: string
  installerDir: string
  installerRan: () => boolean
}

const originalSetupVars = "PIHOLE_INTERFACE=eth0\nQUERY_LOGGING=true\n"

// The local DNS records apps/pihole/scripts/deploy.ts passes, for a stand-in address.
const homeNames = buildDnsHosts("100.64.0.10")

// Every FTL setting the deploy owns: the value the repository wants and the one
// a Pi-hole has after its updater reset it, both as pihole-FTL v6.9.1 prints them.
// The web port of the test takes the place of port 80.
const ownedSettings = (webPort: number) => ({
  "webserver.port": {
    right: `${webPort}o,443os,[::]:${webPort}o,[::]:443os`,
    reset: "8080o,443os,[::]:8080o,[::]:443os",
  },
  "dns.upstreams": {
    right: "[ 1.1.1.1, 1.0.0.1, 8.8.8.8, 8.8.4.4 ]",
    reset: "[]",
  },
  "misc.dnsmasq_lines": { right: "[ all-servers ]", reset: "[]" },
  "dns.rateLimit.count": { right: "0", reset: "1000" },
  "misc.etc_dnsmasq_d": { right: "true", reset: "false" },
  "ntp.sync.active": { right: "false", reset: "true" },
  "dns.hosts": { right: `[ ${homeNames.join(", ")} ]`, reset: "[]" },
})
type OwnedSetting = keyof ReturnType<typeof ownedSettings>
const ownedKeys = Object.keys(ownedSettings(80)) as OwnedSetting[]

// What listens during every run, like pihole-FTL: a DNS port, and a web port with
// the part of Pi-hole's API that signs in. The web password is in a file, which
// the stand-in for `pihole setpassword` writes; without it any password gets a 200
// and no session, as on a Pi-hole that has none.
let dnsPort: number
let webPort: number
let webPasswordFile: string
let listener: ChildProcess

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihole-deploy-"))
  tmpDirs.push(dir)
  webPasswordFile = path.join(dir, "web-password")
  const script = path.join(dir, "listener.py")
  fs.writeFileSync(
    script,
    `import http.server, json, os, sys, threading
class Api(http.server.BaseHTTPRequestHandler):
    def answer(self, given):
        password = open(sys.argv[1]).read() if os.path.exists(sys.argv[1]) else None
        right = password is not None and given == password
        self.send_response(200 if right or password is None else 401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"session": {
            "valid": right or password is None, "sid": "a-session" if right else None}}).encode())
    def do_GET(self):
        self.answer(None)
    def do_POST(self):
        self.answer(json.loads(self.rfile.read(int(self.headers["Content-Length"])))["password"])
    def do_DELETE(self):
        self.send_response(204 if self.headers["sid"] == "a-session" else 401)
        self.end_headers()
    def log_message(self, *args):
        pass
servers = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), Api) for _ in range(2)]
for server in servers:
    threading.Thread(target=server.serve_forever).start()
print(json.dumps([server.server_port for server in servers]), flush=True)
`,
  )
  const started = spawn("python3", ["-I", script, webPasswordFile], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  listener = started
  ;[dnsPort, webPort] = await new Promise<number[]>((resolve, reject) => {
    started.stdout.once("data", (ports) => resolve(JSON.parse(String(ports))))
    started.once("error", reject)
    started.once("exit", (code) =>
      reject(new Error(`the listener stopped at its start, exit code ${code}`)),
    )
  })
})

afterAll(() => {
  listener.kill()
})

const settingsWith = (value: "right" | "reset"): Record<string, string> =>
  Object.fromEntries(
    Object.entries(ownedSettings(webPort)).map(([key, v]) => [key, v[value]]),
  )

type Host = { dir: string; result: () => Omit<Result, "status" | "output"> }

// Makes one stand-in host: commands that keep their state in files, so a start
// or an install behaves like the host.
const makeHost = (options: Options): Host => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihole-deploy-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  const commands = path.join(dir, "commands")
  const state = path.join(dir, "state")
  const configDir = path.join(dir, "etc-pihole")
  const log = path.join(dir, "calls.log")
  ;[bin, commands, state, configDir].forEach((d) => fs.mkdirSync(d))
  fs.writeFileSync(log, "")
  if (options.webPassword === undefined)
    fs.rmSync(webPasswordFile, { force: true })
  else fs.writeFileSync(webPasswordFile, options.webPassword)

  const write = (file: string, body: string) =>
    fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 })

  // Ansible's git module splits its git path at spaces, so a git that lives in a
  // folder with one (Infinitary's own, under Application Support) fails. Put a git
  // on `bin`, which is first on the PATH, that hands over to the real one. The real
  // path travels in the environment, so no quoting of it is needed.
  write(path.join(bin, "git"), `exec "$PIHOLE_TEST_REAL_GIT" "$@"\n`)

  // macOS has no `timeout`, and no stand-in needs one.
  write(path.join(bin, "timeout"), `shift; exec "$@"\n`)

  // Gives a setting the value it had before the run, in one of the state files.
  const putBack = (key: string, file: string) =>
    `{ grep -v '^${key}=' '${state}/${file}'; grep '^${key}=' '${state}/settings.first'; } > '${state}/${file}.new'; mv '${state}/${file}.new' '${state}/${file}'`

  // What `pihole api config` prints: the settings as JSON, each as its own type.
  const apiConfig = path.join(state, "api-config.py")
  fs.writeFileSync(
    apiConfig,
    `import json, sys
config = {}
for line in open(sys.argv[1]):
    key, _, value = line.strip().partition("=")
    if value.startswith("["):
        value = [v.strip(' "') for v in value.strip("[]").split(",") if v.strip()]
    elif value in ("true", "false"):
        value = value == "true"
    elif value.isdigit():
        value = int(value)
    *tables, leaf = key.split(".")
    table = config
    for name in tables:
        table = table.setdefault(name, {})
    table[leaf] = value
print(json.dumps({"config": config}, indent=2))
`,
  )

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
  setpassword) [ -n "$2" ] || exit 1
    ${options.passwordDropped ? ":" : `printf '%s' "$2" > '${webPasswordFile}'`} ;;
  api)
    [ "$(grep -c '^pihole api' '${log}')" -gt ${options.ftlNotReady ?? 0} ] || { echo "API not available. Please check connectivity"; exit 1; }
    cp '${state}/settings' '${state}/running'
    ${options.ftlIgnores ? putBack(options.ftlIgnores, "running") : ":"}
    python3 -I '${apiConfig}' '${state}/running' ;;
esac
exit 0
`,
  )
  // pihole-FTL --config <key> [value]: reads and writes a settings file. Like
  // the real one it only sets leaf keys: Pi-hole v6 has dns.domain.name, and
  // dns.domain is the table that holds it. Reading a table prints one
  // "key = value" line per setting in it; setting one fails. A list is written as
  // JSON and printed as `[ a, b ]`, without the quotes.
  write(
    path.join(commands, "pihole-FTL"),
    `echo "pihole-FTL $*" >> '${log}'
[ "$1" = --config ] || exit 0
key=$2
if [ $# -ge 3 ]; then
  grep -q "^$key=" '${state}/settings' || { echo "Unknown config option: $key" >&2; exit 2; }
  ${options.ftlRejects ? `[ "$key" != '${options.ftlRejects}' ] || { echo "Invalid value for $key: $3" >&2; exit 3; }` : ":"}
  printed=$(printf '%s' "$3" | sed 's/^\\["/[ /; s/"]$/ ]/; s/", *"/, /g')
  grep -v "^$key=" '${state}/settings' > '${state}/settings.new'
  echo "$key=$printed" >> '${state}/settings.new'
  mv '${state}/settings.new' '${state}/settings'
elif grep -q "^$key=" '${state}/settings'; then
  value=$(grep "^$key=" '${state}/settings' | cut -d= -f2-)
  ${options.ftlPrintsPairs ? `echo "$key = $value"` : `echo "$value"`}
  ${
    options.ftlDrops
      ? `writes=$(grep -c '^pihole-FTL --config ${options.ftlDrops.key} .' '${log}')
  if [ "$key" = '${options.ftlDrops.key}' ] && [ "$writes" -ge 1 ] && [ "$writes" -le ${options.ftlDrops.writes} ]; then
    ${putBack(options.ftlDrops.key, "settings")}
  fi`
      : ":"
  }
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
      ...settingsWith("reset"),
      "dns.domain.name": "lan",
      ...options.ftlSettings,
    })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
  )
  fs.copyFileSync(
    path.join(state, "settings"),
    path.join(state, "settings.first"),
  )

  const install = (...names: string[]) =>
    names.forEach((n) =>
      fs.copyFileSync(path.join(commands, n), path.join(bin, n)),
    )
  const ftl = options.ftl ?? { active: true, enabled: true }
  if (options.host === "installed") {
    install("pihole", "pihole-FTL")
    fs.writeFileSync(path.join(configDir, "pihole.toml"), "# pihole\n")
    if (options.leftoverSetupVars)
      fs.writeFileSync(
        path.join(configDir, "setupVars.conf"),
        originalSetupVars,
      )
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

  return {
    dir,
    result: () => {
      const calls = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
      const setupVarsPath = path.join(configDir, "setupVars.conf")
      return {
        calls,
        setupVars: fs.existsSync(setupVarsPath)
          ? fs.readFileSync(setupVarsPath, "utf8")
          : undefined,
        settings: Object.fromEntries(
          fs
            .readFileSync(path.join(state, "settings"), "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const at = line.indexOf("=")
              return [line.slice(0, at), line.slice(at + 1)]
            }),
        ),
        ftl: {
          active: fs.existsSync(path.join(state, "active")),
          enabled: fs.existsSync(path.join(state, "enabled")),
        },
        configDir,
        installerDir: path.join(dir, "etc-pi-hole"),
        installerRan: () => calls.some((c) => c.startsWith("basic-install.sh")),
      }
    },
  }
}

// The installer is a git repository, as the play clones it. Its stand-in logs,
// and leaves a working Pi-hole behind. Like the real one it moves setupVars.conf
// away when it has read it.
const makeInstaller = (dir: string, options: Options): string => {
  const installerRepo = path.join(dir, "installer-src")
  const [bin, commands, state] = ["bin", "commands", "state"].map((d) =>
    path.join(dir, d),
  )
  fs.mkdirSync(path.join(installerRepo, "automated install"), {
    recursive: true,
  })
  fs.writeFileSync(
    path.join(installerRepo, "automated install", "basic-install.sh"),
    `#!/bin/sh
echo "basic-install.sh $* skip=\${PIHOLE_SKIP_OS_CHECK:-unset}" >> '${dir}/calls.log'
${options.failing === "install" ? 'echo "Error: Unable to install Pi-hole dependency package." >&2; exit 1' : ""}
cp '${commands}/pihole' '${commands}/pihole-FTL' '${bin}/'
touch '${state}/active' '${state}/enabled' '${dir}/etc-pihole/pihole.toml'
mkdir -p '${dir}/etc-pihole/migration_backup_v6'
[ ! -e '${dir}/etc-pihole/setupVars.conf' ] || mv '${dir}/etc-pihole/setupVars.conf' '${dir}/etc-pihole/migration_backup_v6/'
`,
    { mode: 0o755 },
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
  return installerRepo
}

// Where the play runs in a test: on this computer, with a host's own commands.
const here = {
  hosts: "all",
  connection: "local",
  environment: { PATH: "{{ test_dir }}/bin:{{ test_path }}" },
}
const readPlay = () =>
  parse(fs.readFileSync(path.join(deployment, "index.yml"), "utf8"))[0]

// The whole play, as it is in index.yml.
const wholePlay = () => ({ ...readPlay(), ...here })

// Only what brings the settings back on a host that has Pi-hole: settings.yml,
// with index.yml's variables. The whole play takes too long for many hosts.
const settingsPlay = () => ({
  ...here,
  gather_facts: false,
  vars: {
    ...readPlay().vars,
    pihole_toml: { stat: { exists: true } },
    pihole_needs_install: false,
  },
  tasks: [{ "ansible.builtin.include_tasks": "settings.yml" }],
})

// Runs a play once against the hosts. The play's own paths and ports are
// variables, so nothing here touches /etc. It needs ansible-playbook. The apt
// and sshd tasks are tagged `os` and skipped.
const runHosts = (
  play: object,
  hosts: Host[],
  vars: Record<string, unknown>,
) => {
  const { dir } = hosts[0]

  const realPlaybook = path.join(dir, "real.yml")
  fs.writeFileSync(
    realPlaybook,
    stringify([play])
      // the test does not run as root, so it cannot chown
      .replace(/^\s*owner: root\n/m, ""),
  )
  for (const file of ["settings.yml", "ftl-settings.yml"])
    fs.copyFileSync(path.join(deployment, file), path.join(dir, file))
  const inventory = path.join(dir, "inventory.json")
  fs.writeFileSync(
    inventory,
    JSON.stringify({
      all: {
        hosts: Object.fromEntries(
          hosts.map((h, i) => [`host-${i}`, { test_dir: h.dir }]),
        ),
      },
    }),
  )

  const git = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" })
  const realGit = git.stdout.trim()
  if (git.status !== 0 || !realGit) throw new Error("git is not installed")
  const result = spawnSync(
    "ansible-playbook",
    [
      realPlaybook,
      "--inventory",
      inventory,
      "--skip-tags",
      "os",
      "--forks",
      "16",
      "--extra-vars",
      JSON.stringify({
        test_path: process.env.PATH,
        pihole_password: "hunter2",
        ansible_host: "10.2.0.131",
        ansible_become: false,
        pihole_installer_dir: "{{ test_dir }}/etc-pi-hole",
        pihole_config_dir: "{{ test_dir }}/etc-pihole",
        pihole_dns_port: dnsPort,
        pihole_web_port: webPort,
        pihole_settle_seconds: 0,
        pihole_gravity_poll_seconds: 1,
        pihole_ftl_round_seconds: 0,
        ...vars,
      }),
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        PIHOLE_TEST_REAL_GIT: realGit,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_PIPELINING: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  }
}

const runPlay = (options: Options): Result => {
  const host = makeHost(options)
  const { dir } = host
  const osInfo = options.os ?? { id: "debian", versionId: "12" }
  const osRelease = path.join(dir, "os-release")
  fs.writeFileSync(
    osRelease,
    `PRETTY_NAME="x"\nID=${osInfo.id}\nVERSION_ID="${osInfo.versionId}"\n`,
  )

  const run = runHosts(wholePlay(), [host], {
    pihole_installer_repo: makeInstaller(dir, options),
    pihole_os_release_file: osRelease,
    ...options.vars,
  })
  return { ...run, ...host.result() }
}

// Runs only the settings steps, on a host that has Pi-hole.
const runSettings = (options: Omit<Options, "host">): Result => {
  const host = makeHost({ ...options, host: "installed" })
  return {
    ...runHosts(settingsPlay(), [host], options.vars ?? {}),
    ...host.result(),
  }
}

// setupVars.conf as the installer read it: the installer moves it here.
const installerRead = (result: Result) =>
  fs.readFileSync(
    path.join(result.configDir, "migration_backup_v6", "setupVars.conf"),
    "utf8",
  )

const stopsFtl = (calls: string[]) =>
  calls.filter((c) => /^systemctl .*\b(stop|disable|restart)\b/.test(c))

describe("a host that already has a working Pi-hole", () => {
  it("never runs the installer or writes setupVars.conf", () => {
    const result = runPlay({ host: "installed" })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.output).toContain("Pi-hole is already installed")
    expect(result.installerRan()).toBe(false)
    // the installer's source is not even cloned
    expect(fs.existsSync(result.installerDir)).toBe(false)
    expect(
      fs.readdirSync(result.configDir).filter((f) => f.includes("setupVars")),
    ).toEqual([])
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
      ftlSettings: { ...settingsWith("right"), "dns.domain.name": "" },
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

  it("sets a DNS domain with upper case letters as it is given", () => {
    const result = runSettings({ vars: { pihole_dns_domain: "Home.Arpa" } })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.settings["dns.domain.name"]).toBe("Home.Arpa")
  })

  it("reads the value out of a key = value line", () => {
    const result = runPlay({
      host: "installed",
      ftlPrintsPairs: true,
      ftlSettings: { ...settingsWith("right"), "dns.domain.name": "" },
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
      ftlSettings: { ...settingsWith("right"), "ntp.sync.active": "true" },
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
      ftlSettings: settingsWith("right"),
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
      leftoverSetupVars: true,
      vars: { pihole_reinstall: true },
    })

    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=unset")
    expect(result.calls).toContain(
      "basic-install.sh --unattended --reconfigure skip=unset",
    )
    expect(installerRead(result)).toContain("IPV4_ADDRESS=10.2.0.131/8")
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
    // Pi-hole's next update would take the file for a v5 configuration
    expect(result.setupVars).toBeUndefined()
  })
})

// The rule, from the ask and the README: whatever a Pi-hole lost, one deploy ends
// with every setting it owns at the repository's value, and it writes only the
// wrong ones. A leftover setupVars.conf, which would reset it again, is gone.
describe("a Pi-hole that lost any of its settings", () => {
  // Every combination of settings that are right or reset. Half of the hosts
  // have the leftover file. On every third one the right lists are in the order
  // and with the quotes another writer can give them.
  const starts = Array.from({ length: 2 ** ownedKeys.length }, (_, n) => {
    const lost = ownedKeys.filter((_key, bit) => n & (1 << bit))
    return {
      lost,
      leftoverSetupVars: lost.length % 2 === 0,
      otherForm: n % 3 === 0,
    }
  })

  it(`has them all back after one deploy, from each of ${starts.length} start states`, () => {
    const right = settingsWith("right")
    const otherForm = {
      "dns.upstreams": '[ "8.8.4.4", "8.8.8.8", "1.0.0.1", "1.1.1.1" ]',
      "dns.hosts": `[ ${[...homeNames].reverse().join(", ")} ]`,
    }
    const hosts = starts.map((start) =>
      makeHost({
        host: "installed",
        leftoverSetupVars: start.leftoverSetupVars,
        ftlSettings: {
          ...right,
          ...(start.otherForm && otherForm),
          ...Object.fromEntries(
            start.lost.map((key) => [key, settingsWith("reset")[key]]),
          ),
        },
      }),
    )
    const run = runHosts(settingsPlay(), hosts, {
      pihole_dns_hosts: homeNames,
    })

    expect(run.output).not.toMatch(/(failed|unreachable)=[1-9]/)
    expect(run.status).toBe(0)
    const ends = hosts.map((host) => host.result())
    expect(
      ends.map((end, i) => ({
        start: starts[i],
        written: end.calls
          .filter((c) => /^pihole-FTL --config \S+ ./.test(c))
          .map((c) => c.split(" ")[2])
          .sort(),
        settings: end.settings,
        setupVars: end.setupVars,
      })),
    ).toEqual(
      starts.map((start) => ({
        start,
        written: [...start.lost].sort(),
        settings: {
          "dns.domain.name": "lan",
          ...right,
          ...(start.otherForm &&
            Object.fromEntries(
              Object.entries(otherForm).filter(
                ([key]) => !start.lost.includes(key as OwnedSetting),
              ),
            )),
        },
        setupVars: undefined,
      })),
    )
  })

  it("has them all back after one run of the whole play, without the installer", () => {
    const result = runPlay({
      host: "installed",
      leftoverSetupVars: true,
      vars: { pihole_dns_hosts: homeNames },
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.settings).toEqual({
      "dns.domain.name": "lan",
      ...settingsWith("right"),
    })
    expect(result.calls).toContain("pihole setpassword")
    expect(result.setupVars).toBeUndefined()
    expect(result.installerRan()).toBe(false)
  })

  // Seen on Pi-hole FTL v6.9.1: a restart caused by one write drops the next,
  // which the settings file still has when it is read right after the write.
  it("has a setting back that Pi-hole dropped after it was read back", () => {
    const result = runSettings({
      ftlDrops: { key: "ntp.sync.active", writes: 1 },
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.settings["ntp.sync.active"]).toBe("false")
  })

  it("waits for a running Pi-hole that does not answer at first", () => {
    const result = runSettings({ ftlNotReady: 3 })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.calls.filter((c) => c === "pihole api")).toHaveLength(4)
  })

  it.each([
    [
      "Pi-hole never keeps it",
      { ftlDrops: { key: "ntp.sync.active", writes: 100 } },
    ],
    ["the running Pi-hole never takes it", { ftlIgnores: "ntp.sync.active" }],
  ])("fails, naming the setting, when %s", (_case, options) => {
    const result = runPlay({ host: "installed", ...options })

    expect(result.status).not.toBe(0)
    expect(result.output).toMatch(
      /the step "Stop when Pi-hole does not keep a setting" failed:[^\n]*ntp\.sync\.active: after 10 rounds, pihole\.toml has (true|false) and the running Pi-hole does not have the repository's value/,
    )
    expect(result.output).not.toContain("misc.dnsmasq_lines: after")
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it.each([
    ["none", undefined, "it asks for no password"],
    [
      "an old one",
      "correct-horse",
      "it does not accept the configured password (HTTP status 401)",
    ],
  ])(
    "fails when the web password is still %s after the run",
    (_case, webPassword, says) => {
      const result = runPlay({
        host: "installed",
        webPassword,
        passwordDropped: true,
      })

      expect(result.status).not.toBe(0)
      expect(result.output).toContain(
        `the step "Check the web interface accepts only the configured password" failed: ${says}`,
      )
      expect(result.output).not.toContain("hunter2")
    },
  )

  it("keeps its home names when the caller passes none", () => {
    const names = "[ 100.64.0.10 ha.smith-simms.family, 10.0.0.9 printer.lan ]"
    const result = runSettings({ ftlSettings: { "dns.hosts": names } })

    expect(result.status).toBe(0)
    expect(result.settings["dns.hosts"]).toBe(names)
  })

  it("prints the home names it replaces", () => {
    const result = runSettings({
      ftlSettings: { "dns.hosts": "[ 10.0.0.9 printer.lan ]" },
      vars: { pihole_dns_hosts: homeNames },
    })

    expect(result.status).toBe(0)
    expect(result.output).toContain("(had [ 10.0.0.9 printer.lan ])")
  })
})

describe("a fresh host", () => {
  it("installs Pi-hole, writing setupVars.conf first", () => {
    const result = runPlay({ host: "fresh" })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.calls).toContain("basic-install.sh --unattended skip=unset")
    expect(installerRead(result)).toContain("IPV4_ADDRESS=10.2.0.131/8")
    expect(installerRead(result)).toMatch(
      /\nPIHOLE_DNS_1=1\.1\.1\.1\nPIHOLE_DNS_2=1\.0\.0\.1\nPIHOLE_DNS_3=8\.8\.8\.8\nPIHOLE_DNS_4=8\.8\.4\.4\n?$/,
    )
    ownedKeys
      .filter((key) => key !== "dns.hosts")
      .forEach((key) =>
        expect(result.settings[key]).toBe(settingsWith("right")[key]),
      )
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
