import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse, stringify } from "yaml"
import { buildDnsHosts } from "../dns-hosts"

const plays = path.join(__dirname, "..")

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
  // an FTL setting that pihole-FTL drops again, after a write was read back once or
  // before anything reads it, and for how many writes
  ftlDrops?: { key: string; writes: number; unread?: boolean }
  // how many times the running Pi-hole gives no answer to a sign-in
  ftlNotReady?: number
  // an FTL setting the running Pi-hole never takes from its settings file
  ftlIgnores?: string
  // FTL settings that the running Pi-hole has otherwise than its settings file
  ftlRunning?: Record<string, string>
  // the custom dnsmasq lines the host has, besides or instead of all-servers
  dnsmasqLines?: string[]
  // the web password the host has; none when left out
  webPassword?: string
  // Pi-hole's app password, which signs in too
  appPassword?: string
  // the web sign-in needs a second factor, and Pi-hole gives a used code this
  // many times before a new one comes
  usedCodes?: number
  // the web interface sends a request for its settings to another address
  webRedirects?: boolean
  // `pihole setpassword` exits 0 and changes nothing
  passwordDropped?: boolean
  // Pi-hole answers DNS without an upstream: from its cache, with the address it
  // gives for a blocked name, or as the authority for the name's domain
  dnsWithoutUpstream?: "cached" | "blocked" | "authoritative"
  // only for names in this domain, and an upstream answers the others
  dnsWithoutUpstreamFor?: string
  // someone edited pihole.toml: with [misc] first and the next header indented, or
  // with the custom lines in a form this play does not read
  tomlByHand?: "indented" | "dotted"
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
  // and those of the running Pi-hole
  running: Record<string, string>
  dnsmasqLines: string[]
  webPassword: string | undefined
  // the command lines between ansible-playbook and `pihole setpassword`
  aboveSetpassword: string | undefined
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

// Lines someone added by hand. One has commas of its own.
const customLines = [
  "address=/printer.lan/10.0.0.9",
  "dhcp-option=3,192.168.1.1",
]

// What pihole.toml has besides the settings this play reads from it.
const storedSecrets = [
  "$BALLOON-SHA256$v=1$s=1024,t=32$b3RoZXItc2FsdA==$b3RoZXItaGFzaC1vZi1hLXBhc3N3b3Jk",
  "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
]

// pihole.toml in the form pihole-FTL v6.9.1 writes it, where only the headers of the
// top tables are not indented, or in a form that TOML allows too.
const piholeToml = (dnsmasqLines: string[], byHand?: Options["tomlByHand"]) => {
  const list = dnsmasqLines.length
    ? `[
${dnsmasqLines.map((line) => `    ${JSON.stringify(line)}`).join(",\n")}
  ] ### CHANGED, default = []`
    : "[]"
  const webserver = `[webserver]
  threads = 50

  [webserver.api]
    pwhash = "${storedSecrets[0]}"
    totp_secret = "${storedSecrets[1]}"
`
  const misc = `[misc]
  privacylevel = 0
  dnsmasq_lines = ${list}

  [misc.check]
    load = true
`
  if (byHand === "indented") return `${misc}\n  ${webserver}`
  if (byHand === "dotted") return `misc.dnsmasq_lines = ${list}\n\n${webserver}`
  return `${webserver}\n${misc}\n[debug]\n  all = false\n`
}

// What a real Pi-hole v6.9.1 made dig print for the two domains the play asks
// for: the address, and the SOA record with its signature for a name without records.
const publicDomains = {
  "example.com": {
    address: "104.20.23.154",
    soa: "1800 IN SOA elliott.ns.cloudflare.com. dns.cloudflare.com. 2422151317 10000 2400 604800 1800",
    signature:
      "1800 IN RRSIG SOA 13 2 1800 20261229151652 20261227131652 34505 example.com. Ql7eftoMi4mVn9x7n3AmCbrY9Df6SLU9kC+6jEHmL94XEe/LDcd0+5aA JtA9aYNGv6tdVbbiGRp4IJQ9fIqwmw==",
  },
  "iana.org": {
    address: "192.0.43.8",
    soa: "3600 IN SOA sns.dns.icann.org. noc.dns.icann.org. 2026120318 7200 3600 1209600 3600",
    signature:
      "3600 IN RRSIG SOA 13 2 3600 20270111123533 20261220235502 1621 iana.org. JwbRXto8DuVBAp1+8f3mTP/akfTwyFKTwDkcZxM1/j8VGciAM0QWJUWn Mc992kumtOUulm8AEgotcxSzG4UVEg==",
  },
}

// What listens during every run, like pihole-FTL: a DNS port, and a web port for
// each host with the parts of Pi-hole's API the play uses. The file named after
// a web port holds the folder of the host it belongs to. The answers follow
// Pi-hole's src/api/auth.c: with no web password any password gets a 200 and no
// session. It says so when the password of a sign-in is in one of the files that
// Ansible has on the host at that moment. A web request on the DNS port is one that left the Pi-hole, through a
// proxy or a redirect, and goes to the file `strays`.
let listenerDir: string
let dnsPort: number
let webPorts: number[]
let listener: ChildProcess
const mostHosts = 2 ** ownedKeys.length

const startListener = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihole-deploy-"))
  tmpDirs.push(dir)
  listenerDir = dir
  const script = path.join(dir, "listener.py")
  fs.writeFileSync(
    script,
    `import http.server, json, sys, threading, tomllib
from pathlib import Path
root = Path(sys.argv[1])
class Api(http.server.BaseHTTPRequestHandler):
    def host(self, name):
        port = str(self.server.server_port)
        if self.server is servers[0]:
            with open(root / "strays", "a") as strays:
                strays.write(f"{self.command} {self.path}\\n")
            self.answer(502, {})
            return None
        host = Path((root / port).read_text())
        with open(host / "calls.log", "a") as log:
            log.write(name + "\\n")
        return host
    def answer(self, status, body, **headers):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        for key, value in headers.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())
    def config(self, host):
        config = {}
        for line in (host / "state/running").read_text().splitlines():
            key, _, value = line.partition("=")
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
        config["misc"]["dnsmasq_lines"] = tomllib.loads((host / "etc-pihole/pihole.toml").read_text())["misc"]["dnsmasq_lines"]
        return config
    def do_GET(self):
        host = self.host("api config")
        if not host:
            return
        options = json.loads((host / "state/api.json").read_text())
        if self.headers["sid"] != "a-session":
            self.answer(401, {"error": {"key": "unauthorized", "message": "Unauthorized"}})
        elif options.get("webRedirects"):
            self.answer(302, {}, Location=f"http://127.0.0.1:{servers[0].server_port}{self.path}")
        else:
            self.answer(200, {"config": self.config(host)})
    def do_POST(self):
        host = self.host("api login")
        if not host:
            return
        options = json.loads((host / "state/api.json").read_text())
        logins = (host / "calls.log").read_text().splitlines().count("api login")
        given = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        files = [f for f in (host / "task-files/host").rglob("*") if f.is_file()]
        if any(given["password"] in f.read_text() for f in files):
            self.host("api login: the password is in a file")
        saved = host / "state/web-password"
        password = saved.read_text() if saved.exists() else None
        if logins <= options.get("ftlNotReady", 0):
            return
        def session(status, valid, sid, message):
            self.answer(status, {"session": {"valid": valid, "totp": "usedCodes" in options, "sid": sid, "message": message}})
        if password is None:
            session(200, True, None, "password incorrect")
        elif given["password"] == password:
            if "usedCodes" in options and given.get("totp") != 222222:
                self.answer(401, {"error": {"key": "unauthorized", "message": "Reused 2FA token"}})
            else:
                session(200, True, "a-session", "password correct")
        elif given["password"] == options.get("appPassword"):
            session(200, True, "a-session", "app-password correct")
        else:
            session(401, False, None, "password incorrect")
    def do_DELETE(self):
        if self.host("api logout"):
            self.send_response(204 if self.headers["sid"] == "a-session" else 401)
            self.end_headers()
    def log_message(self, *args):
        pass
servers = [http.server.ThreadingHTTPServer(("127.0.0.1", 0), Api) for _ in range(int(sys.argv[2]) + 1)]
for server in servers:
    threading.Thread(target=server.serve_forever).start()
print(json.dumps([server.server_port for server in servers]), flush=True)
`,
  )
  const started = spawn("python3", ["-I", script, dir, String(mostHosts)], {
    stdio: ["ignore", "pipe", "inherit"],
  })
  listener = started
  ;[dnsPort, ...webPorts] = await new Promise<number[]>((resolve, reject) => {
    started.stdout.once("data", (ports) => resolve(JSON.parse(String(ports))))
    started.once("error", reject)
    started.once("exit", (code) =>
      reject(new Error(`the listener stopped at its start, exit code ${code}`)),
    )
  })
}

/** A block of tests that run plays, with the listener for their hosts. */
const describePlays = (name: string, tests: () => void) =>
  needsAnsible(describe)(name, () => {
    beforeAll(startListener)
    afterAll(() => {
      listener.kill()
    })
    tests()
  })

const readIfThere = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined

const printedList = (entries: string[]) =>
  entries.length ? `[ ${entries.join(", ")} ]` : "[]"

const settingsWith = (
  value: "right" | "reset",
  webPort = webPorts[0],
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(ownedSettings(webPort)).map(([key, v]) => [key, v[value]]),
  )

type Host = {
  dir: string
  webPort: number
  result: () => Omit<Result, "status" | "output">
}

// Makes one stand-in host: commands that keep their state in files, so a start
// or an install behaves like the host. Each host of one run has its own number.
const makeHost = (options: Options, number = 0): Host => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pihole-deploy-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  const commands = path.join(dir, "commands")
  const state = path.join(dir, "state")
  const configDir = path.join(dir, "etc-pihole")
  const log = path.join(dir, "calls.log")
  ;[bin, commands, state, configDir].forEach((d) => fs.mkdirSync(d))
  fs.writeFileSync(log, "")
  const webPort = webPorts[number]
  fs.writeFileSync(path.join(listenerDir, String(webPort)), dir)
  const { ftlNotReady, usedCodes, webRedirects, appPassword } = options
  fs.writeFileSync(
    path.join(state, "api.json"),
    JSON.stringify({ ftlNotReady, usedCodes, webRedirects, appPassword }),
  )
  if (options.webPassword !== undefined)
    fs.writeFileSync(path.join(state, "web-password"), options.webPassword)
  const osInfo = options.os ?? { id: "debian", versionId: "12" }
  fs.writeFileSync(
    path.join(dir, "os-release"),
    `PRETTY_NAME="x"\nID=${osInfo.id}\nVERSION_ID="${osInfo.versionId}"\n`,
  )

  const write = (file: string, body: string) =>
    fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 })

  // Ansible's git module splits its git path at spaces, so a git that lives in a
  // folder with one (Infinitary's own, under Application Support) fails. Put a git
  // on `bin`, which is first on the PATH, that hands over to the real one. The real
  // path travels in the environment, so no quoting of it is needed.
  write(path.join(bin, "git"), `exec "$PIHOLE_TEST_REAL_GIT" "$@"\n`)

  // Debian 11, which Pi-hole supports, has Python 3.9.
  write(
    path.join(bin, "python3"),
    `echo "ModuleNotFoundError: No module named 'tomllib'" >&2; exit 1\n`,
  )

  // Prints for each name in its arguments what dig prints: for the domain itself,
  // which a Pi-hole can know already, and for any other name in it. Like the real
  // one it exits 9 when one of the names got no answer.
  const digPrints = (answer: string, authority: string, signature = "") =>
    `case "$*" in *+short*) echo "${answer}" ;; *) echo "${authority}" ;; esac
    case "$*" in *+dnssec*) echo "${signature}" ;; esac`
  const digAnswers = Object.entries(publicDomains).map(
    ([domain, { address, soa, signature }]) => {
      const forwarded = [
        digPrints(address, ""),
        digPrints("", `${domain}. ${soa}`, `${domain}. ${signature}`),
      ]
      const blocked = digPrints("0.0.0.0", "")
      const ownSoa = digPrints(
        "",
        `${domain}. 600 IN SOA ns.home.lan. hostmaster.ns.home.lan. 1798467514 1200 180 1209600 600`,
      )
      const local = {
        cached: [
          forwarded[0],
          'echo ";; no servers could be reached"; status=9',
        ],
        blocked: [blocked, blocked],
        authoritative: [ownSoa, ownSoa],
      }
      const { dnsWithoutUpstream, dnsWithoutUpstreamFor = domain } = options
      const [known, unknown] =
        dnsWithoutUpstream && dnsWithoutUpstreamFor === domain
          ? local[dnsWithoutUpstream]
          : forwarded
      return `  ${domain}) ${known} ;;
  *.${domain}) ${unknown} ;;`
    },
  )
  write(
    path.join(bin, "dig"),
    `echo "dig $*" >> '${log}'
status=0
for name in "$@"; do case "$name" in
${digAnswers.join("\n")}
esac; done
exit $status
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
    # The command lines between this one and ansible-playbook's.
    pid=$PPID
    while above=$(ps -ww -o args= -p "$pid"); do
      case "$above" in *ansible-playbook*) break ;; esac
      echo "$above" >> '${state}/above-setpassword'
      pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
    done
    ${options.passwordDropped ? ":" : `printf '%s' "$2" > '${state}/web-password'`} ;;
esac
exit 0
`,
  )
  // pihole-FTL --config <key> [value]: reads and writes a settings file. Like
  // the real one it only sets leaf keys: Pi-hole v6 has dns.domain.name, and
  // dns.domain is the table that holds it. Reading a table prints one
  // "key = value" line per setting in it; setting one fails. A list is written as
  // JSON and printed as `[ a, b ]`, without the quotes. In pihole.toml it changes
  // only the custom dnsmasq lines, the one setting the play reads from there. The
  // running Pi-hole takes the write, unless it ignores or drops it: then it writes
  // what it still has over the settings file. An empty value is '' in the log, so a
  // write of one does not look like a read.
  const drops = options.ftlDrops
  write(
    path.join(commands, "pihole-FTL"),
    `empty=
[ $# -lt 3 ] || [ -n "$3" ] || empty="''"
echo "pihole-FTL $*$empty" >> '${log}'
toml='${configDir}/pihole.toml'
copy_key() {
  { grep -v "^$key=" "$2"; grep "^$key=" "$1"; } > "$2.new"
  mv "$2.new" "$2"
}
dropped() {
  ${
    drops
      ? `[ "$key" = '${drops.key}' ] || return 1
  writes=$(grep -c '^pihole-FTL --config ${drops.key} .' '${log}')
  [ "$writes" -ge 1 ] && [ "$writes" -le ${drops.writes} ]`
      : "return 1"
  }
}
${
  options.usedCodes === undefined
    ? `[ "$1" != --totp ] || echo 0`
    : `[ "$1" != --totp ] || if [ "$(grep -c -- --totp '${log}')" -le ${options.usedCodes} ]; then echo 111111; else echo 222222; fi`
}
[ "$1" = --config ] || exit 0
key=$2
if [ $# -ge 3 ]; then
  grep -q "^$key=" '${state}/settings' || { echo "Unknown config option: $key" >&2; exit 2; }
  ${options.ftlRejects ? `[ "$key" != '${options.ftlRejects}' ] || { echo "Invalid value for $key: $3" >&2; exit 3; }` : ":"}
  printed=$(printf '%s' "$3" | sed 's/^\\["/[ /; s/"]$/ ]/; s/", *"/, /g')
  grep -v "^$key=" '${state}/settings' > '${state}/settings.new'
  echo "$key=$printed" >> '${state}/settings.new'
  mv '${state}/settings.new' '${state}/settings'
  if dropped; then ${drops?.unread ? `copy_key '${state}/running' '${state}/settings'` : ":"}
  elif [ "$key" != '${options.ftlIgnores ?? ""}' ]; then copy_key '${state}/settings' '${state}/running'
  fi
  if [ "$key" = misc.dnsmasq_lines ]; then
    lines=$3 perl -0777 -i -pe 's/^  dnsmasq_lines = \\K\\[.*?\\]/$ENV{lines}/ms' "$toml"
  fi
elif grep -q "^$key=" '${state}/settings'; then
  value=$(grep "^$key=" '${state}/settings' | cut -d= -f2-)
  ${options.ftlPrintsPairs ? `echo "$key = $value"` : `echo "$value"`}
  ! dropped || copy_key '${state}/running' '${state}/settings'
elif grep -q "^$key\\." '${state}/settings'; then
  grep "^$key\\." '${state}/settings' | sed 's/=/ = /'
else
  echo "Unknown config option: $key" >&2; exit 2
fi
`,
  )
  const settings: Record<string, string> = {
    ...settingsWith("reset", webPort),
    "dns.domain.name": "lan",
    ...options.ftlSettings,
  }
  const lines =
    options.dnsmasqLines ??
    (settings["misc.dnsmasq_lines"] === "[]" ? [] : ["all-servers"])
  settings["misc.dnsmasq_lines"] = printedList(lines)
  const writeSettings = (file: string, values: Record<string, string>) =>
    fs.writeFileSync(
      path.join(state, file),
      Object.entries(values)
        .map(([k, v]) => `${k}=${v}\n`)
        .join(""),
    )
  const readSettings = (file: string) =>
    Object.fromEntries(
      fs
        .readFileSync(path.join(state, file), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const at = line.indexOf("=")
          return [line.slice(0, at), line.slice(at + 1)]
        }),
    )
  writeSettings("settings", settings)
  writeSettings("running", { ...settings, ...options.ftlRunning })

  fs.writeFileSync(
    path.join(commands, "pihole.toml"),
    piholeToml(lines, options.tomlByHand),
  )

  const install = (...names: string[]) =>
    names.forEach((n) =>
      fs.copyFileSync(path.join(commands, n), path.join(bin, n)),
    )
  const ftl = options.ftl ?? { active: true, enabled: true }
  if (options.host === "installed") {
    install("pihole", "pihole-FTL")
    fs.copyFileSync(
      path.join(commands, "pihole.toml"),
      path.join(configDir, "pihole.toml"),
    )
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
    webPort,
    result: () => {
      const calls = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
      return {
        calls,
        setupVars: readIfThere(path.join(configDir, "setupVars.conf")),
        settings: readSettings("settings"),
        running: readSettings("running"),
        dnsmasqLines: JSON.parse(
          /^ {2}dnsmasq_lines = (\[.*?\])/ms.exec(
            readIfThere(path.join(configDir, "pihole.toml")) ?? "",
          )?.[1] ?? "[]",
        ),
        webPassword: readIfThere(path.join(state, "web-password")),
        aboveSetpassword: readIfThere(path.join(state, "above-setpassword")),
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
touch '${state}/active' '${state}/enabled'
[ -e '${dir}/etc-pihole/pihole.toml' ] || cp '${commands}/pihole.toml' '${dir}/etc-pihole/'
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
const readPlay = (name = "deployment") =>
  parse(fs.readFileSync(path.join(plays, name, "index.yml"), "utf8"))[0]

// The whole play, as it is in index.yml.
const wholePlay = () => ({ ...readPlay(), ...here })

// Only what brings the settings back on a host that has Pi-hole: settings.yml,
// with the play's variables. The whole play takes too long for many hosts.
const settingsPlay = () => ({
  ...here,
  gather_facts: false,
  vars_files: readPlay().vars_files,
  vars: {
    ...readPlay().vars,
    pihole_toml: { stat: { exists: true } },
    pihole_needs_install: false,
  },
  tasks: [{ "ansible.builtin.include_tasks": "settings.yml" }],
})

// Runs a play once against the hosts. The play's own paths and ports are
// variables, so nothing here touches /etc. It needs ansible-playbook. The apt
// and sshd tasks are tagged `os` and skipped. `name` is the play's own folder. The
// play runs from a folder of that name beside a copy of the deploy's, so it finds
// the files the plays share only where it finds them in the repository.
const runHosts = (
  play: object,
  hosts: Host[],
  vars: Record<string, unknown>,
  {
    args = [],
    env = {},
    name = "deployment",
  }: { args?: string[]; env?: NodeJS.ProcessEnv; name?: string } = {},
) => {
  const { dir } = hosts[0]

  fs.cpSync(path.join(plays, "deployment"), path.join(dir, "deployment"), {
    recursive: true,
  })
  fs.mkdirSync(path.join(dir, name), { recursive: true })
  const realPlaybook = path.join(dir, name, "real.yml")
  fs.writeFileSync(
    realPlaybook,
    stringify([play])
      // the test does not run as root, so it cannot chown
      .replace(/^\s*owner: root\n/m, ""),
  )
  const inventory = path.join(dir, "inventory.json")
  fs.writeFileSync(
    inventory,
    JSON.stringify({
      all: {
        hosts: Object.fromEntries(
          hosts.map((h, i) => [
            `host-${i}`,
            {
              test_dir: h.dir,
              test_web_port: h.webPort,
              ansible_remote_tmp: path.join(h.dir, "task-files/host"),
            },
          ]),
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
      ...args,
      "--extra-vars",
      JSON.stringify({
        test_path: process.env.PATH,
        pihole_password: "hunter2",
        ansible_host: "10.2.0.131",
        ansible_become: false,
        pihole_installer_dir: "{{ test_dir }}/etc-pi-hole",
        pihole_config_dir: "{{ test_dir }}/etc-pihole",
        pihole_os_release_file: "{{ test_dir }}/os-release",
        pihole_dns_port: dnsPort,
        pihole_web_port: "{{ test_web_port }}",
        pihole_settle_seconds: 0,
        pihole_gravity_poll_seconds: 1,
        pihole_ftl_round_seconds: 0,
        pihole_ftl_max_rounds: 6,
        pihole_dns_check_tries: 2,
        pihole_dns_check_seconds: 0,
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
        // Ansible's default, which the household's runs have too.
        ANSIBLE_PIPELINING: "0",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
        // for the tasks a host leaves to this computer
        ANSIBLE_REMOTE_TEMP: path.join(dir, "task-files/here"),
        ...env,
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
  const run = runHosts(wholePlay(), [host], {
    pihole_installer_repo: makeInstaller(host.dir, options),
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

describePlays("a host that already has a working Pi-hole", () => {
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
    expect(empty.calls).toContain("pihole-FTL --config dns.domain.name ''")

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
    expect(result.calls).toContain("pihole-FTL --config dns.domain.name ''")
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

  // Over SSH, the first command line above `pihole setpassword` is the one of ssh, on
  // the computer that deploys.
  it("applies the password without putting it in the output or on a command line above its own", () => {
    const result = runPlay({ host: "installed" })

    expect(result.calls).toContain("pihole setpassword")
    expect(result.webPassword).toBe("hunter2")
    expect(result.output).not.toContain("hunter2")
    expect(result.aboveSetpassword).toContain("python3")
    expect(result.aboveSetpassword).not.toContain("hunter2")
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
      webPassword: "hunter2",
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
// with every setting it owns and the web password at the repository's value, and
// it writes only the wrong ones. A custom dnsmasq line stays. A leftover
// setupVars.conf, which would reset it again, is gone.
describePlays("a Pi-hole that lost any of its settings", () => {
  // Every combination of settings that are right or reset. The rest takes turns:
  // the web password is right, gone or another one, half of the hosts have the
  // leftover file, every fifth one has custom lines, and on every fourth one the
  // right lists are in the order and with the quotes another writer can give them.
  const starts = Array.from({ length: mostHosts }, (_, n) => {
    const lost = ownedKeys.filter((_key, bit) => n & (1 << bit))
    return {
      lost,
      webPassword: ["hunter2", undefined, "correct-horse"][n % 3],
      leftoverSetupVars: lost.length % 2 === 0,
      custom: n % 5 === 0 ? customLines : [],
      otherForm: n % 4 === 0,
    }
  })

  it(`has them all back after one deploy, from each of ${starts.length} start states`, () => {
    const otherForm = {
      "dns.upstreams": '[ "8.8.4.4", "8.8.8.8", "1.0.0.1", "1.1.1.1" ]',
      "dns.hosts": `[ ${[...homeNames].reverse().join(", ")} ]`,
    }
    const hosts = starts.map((start, n) =>
      makeHost(
        {
          host: "installed",
          webPassword: start.webPassword,
          leftoverSetupVars: start.leftoverSetupVars,
          dnsmasqLines: start.lost.includes("misc.dnsmasq_lines")
            ? start.custom
            : [...start.custom, "all-servers"],
          ftlSettings: {
            ...settingsWith("right", webPorts[n]),
            ...(start.otherForm && otherForm),
            ...Object.fromEntries(
              start.lost.map((key) => [key, settingsWith("reset")[key]]),
            ),
          },
        },
        n,
      ),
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
        passwordWrites: end.calls.filter((c) => c === "pihole setpassword")
          .length,
        webPassword: end.webPassword,
        dnsmasqLines: end.dnsmasqLines,
        settings: end.settings,
        setupVars: end.setupVars,
      })),
    ).toEqual(
      starts.map((start, n) => ({
        start,
        written: [...start.lost].sort(),
        passwordWrites: start.webPassword === "hunter2" ? 0 : 1,
        webPassword: "hunter2",
        dnsmasqLines: [...start.custom, "all-servers"],
        settings: {
          "dns.domain.name": "lan",
          ...settingsWith("right", webPorts[n]),
          "misc.dnsmasq_lines": printedList([...start.custom, "all-servers"]),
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
    expect(result.calls).toContain("pihole reloaddns")
    expect(result.setupVars).toBeUndefined()
    expect(result.installerRan()).toBe(false)
  })

  // Seen on Pi-hole FTL v6.9.1: a restart caused by one write drops the next,
  // which the settings file still has when it is read right after the write.
  // The web password is right from the start: a round that sets it would write the
  // dropped setting again too, whether or not the running Pi-hole is asked.
  it("has a setting back that Pi-hole dropped after it was read back", () => {
    const result = runSettings({
      ftlDrops: { key: "ntp.sync.active", writes: 1 },
      webPassword: "hunter2",
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.settings["ntp.sync.active"]).toBe("false")
  })

  it("waits for a running Pi-hole that does not answer at first", () => {
    const result = runSettings({
      ftlNotReady: 3,
      ftlSettings: settingsWith("right"),
      webPassword: "hunter2",
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.calls.filter((c) => c === "api login")).toHaveLength(4)
  })

  // Pi-hole takes each code once, and answers 401 to a used one as it does to a
  // wrong password. The review of this deploy: the wait is no reason to write the
  // password or to flush the DNS cache.
  it("waits for a new code when the web interface has a second factor", () => {
    const result = runPlay({
      host: "installed",
      usedCodes: 2,
      ftlSettings: settingsWith("right"),
      webPassword: "hunter2",
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.calls).toContain("api config")
    expect(result.calls).not.toContain("pihole setpassword")
    expect(result.calls).not.toContain("pihole reloaddns")
  })

  // The review of this deploy: an app password opens a session too, but it is not
  // the password of the web interface.
  it("restores the web password when the configured one is only the app password", () => {
    const result = runSettings({
      ftlSettings: settingsWith("right"),
      webPassword: "correct-horse",
      appPassword: "hunter2",
    })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.webPassword).toBe("hunter2")
  })

  // The review of this deploy: the requests carry the web password in clear text.
  it.each([
    ["a proxy", {}, 0],
    ["a redirect", { webRedirects: true }, 2],
  ])(
    "sends nothing to another address through %s",
    (_case, options, status) => {
      const strays = path.join(listenerDir, "strays")
      fs.rmSync(strays, { force: true })
      const host = makeHost({
        host: "installed",
        ftlSettings: settingsWith("right"),
        webPassword: "hunter2",
        ...options,
      })
      const proxy = `http://127.0.0.1:${dnsPort}`
      const run = runHosts(
        settingsPlay(),
        [host],
        {},
        { env: { http_proxy: proxy, HTTP_PROXY: proxy, no_proxy: "" } },
      )

      expect(fs.existsSync(strays)).toBe(false)
      expect(host.result().calls).toContain("api config")
      expect(run.status).toBe(status)
    },
  )

  // The review of this deploy: without pipelining Ansible puts a task with all it
  // is given in a file on the host, and for the sign-in that is the web password.
  it("signs in without putting the web password in a file on the host", () => {
    const result = runSettings({ webPassword: "hunter2" })

    expect(result.status).toBe(0)
    expect(result.calls.filter((c) => c.startsWith("api login"))).toEqual([
      "api login",
    ])
  })

  // The review of this deploy: only the custom lines are needed from pihole.toml.
  // Here Ansible keeps the file with all that a task is given.
  it.each([
    ["as Pi-hole writes it", undefined],
    ["with indented tables after the custom lines", "indented"],
  ] as const)(
    "gives no task the password hash and the second factor of a pihole.toml %s",
    (_case, tomlByHand) => {
      const host = makeHost({
        host: "installed",
        dnsmasqLines: customLines,
        tomlByHand,
      })
      const run = runHosts(
        settingsPlay(),
        [host],
        {},
        { args: ["-vvv"], env: { ANSIBLE_KEEP_REMOTE_FILES: "1" } },
      )
      const kept = path.join(host.dir, "task-files")
      const given = fs
        .readdirSync(kept, { recursive: true, encoding: "utf8" })
        .map((file) => path.join(kept, file))
        .filter((file) => fs.statSync(file).isFile())
        .map((file) => fs.readFileSync(file, "utf8"))
        .join("\n")

      expect(run.status).toBe(0)
      expect(host.result().dnsmasqLines).toEqual([
        ...customLines,
        "all-servers",
      ])
      expect(given).toContain(customLines[0])
      storedSecrets.forEach((secret) => {
        expect(given).not.toContain(secret)
        expect(run.output).not.toContain(secret)
      })
    },
  )

  // The answer to the review's question about custom DNS rules: keep them. Taking
  // the unread lines for none would write a list without them.
  it("changes nothing when it cannot read the custom lines", () => {
    const result = runPlay({
      host: "installed",
      dnsmasqLines: customLines,
      tomlByHand: "dotted",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      'the step "Parse the custom dnsmasq lines" failed',
    )
    expect(
      result.calls.filter((c) => /^pihole-FTL --config \S+ ./.test(c)),
    ).toEqual([])
  })

  it.each([
    [
      "Pi-hole never keeps it",
      {
        ftlDrops: { key: "ntp.sync.active", writes: 100 },
        vars: { pihole_ftl_max_rounds: 5 },
      },
      "after 5 rounds, pihole.toml does not keep ntp.sync.active.",
    ],
    [
      "the running Pi-hole never takes it",
      { ftlIgnores: "ntp.sync.active" },
      "after 6 rounds, the running Pi-hole does not take ntp.sync.active from pihole.toml.",
    ],
  ])("fails, naming the setting, when %s", (_case, options, says) => {
    const result = runPlay({ host: "installed", ...options })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      `the step "Stop when Pi-hole does not keep what this play sets" failed: ${says}`,
    )
    expect(result.ftl).toEqual({ active: true, enabled: true })
  })

  it.each([
    [
      "none",
      undefined,
      "after 6 rounds, the web interface asks for no password.",
    ],
    [
      "an old one",
      "correct-horse",
      "after 6 rounds, the web interface does not accept the configured password (HTTP status 401, password incorrect).",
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
        `the step "Stop when Pi-hole does not keep what this play sets" failed: ${says}`,
      )
      expect(result.output).not.toContain("hunter2")
    },
  )

  // The answer to the review's question about custom DNS rules: keep them, and
  // add only the one line this deploy owns.
  it.each([
    ["adds all-servers after", customLines, [...customLines, "all-servers"]],
    [
      "writes nothing when all-servers is among",
      ["all-servers", ...customLines],
      ["all-servers", ...customLines],
    ],
  ])("%s the custom dnsmasq lines it has", (_case, before, after) => {
    const result = runSettings({ dnsmasqLines: before })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.dnsmasqLines).toEqual(after)
    expect(
      result.calls.filter((c) => /--config misc\.dnsmasq_lines ./.test(c)),
    ).toHaveLength(after.length - before.length)
  })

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

// The answer to the review's question about both Pi-holes changing at once:
// deploy one at a time, and check DNS between them.
describePlays("two Pi-holes", () => {
  const deployInTurn = (each: Partial<Options>[], args: string[] = []) => {
    const hosts = each.map((options, n) =>
      makeHost({ host: "installed", ...options }, n),
    )
    const run = runHosts(wholePlay(), hosts, {}, { args })
    return { ...run, hosts: hosts.map((host) => host.result()) }
  }
  const deployBoth = (first: Partial<Options>, args: string[] = []) =>
    deployInTurn([first, {}], args)

  it("brings the settings of both back in one run", () => {
    const { status, output, hosts } = deployBoth({})

    expect(output).not.toMatch(/(failed|unreachable)=[1-9]/)
    expect(status).toBe(0)
    hosts.forEach(({ settings, webPassword }, n) => {
      expect(settings).toEqual({
        "dns.domain.name": "lan",
        ...settingsWith("right", webPorts[n]),
        "dns.hosts": "[]",
      })
      expect(webPassword).toBe("hunter2")
    })
  })

  // The review of this deploy: such an answer does not show that DNS works.
  it.each(["cached", "blocked", "authoritative"] as const)(
    "leaves the second alone when the first has only %s answers",
    (dnsWithoutUpstream) => {
      const { status, output, hosts } = deployBoth({ dnsWithoutUpstream })

      expect(status).not.toBe(0)
      expect(output).toContain(
        'the step "Check that Pi-hole gets answers from an upstream DNS server" failed',
      )
      expect(hosts[0].settings["ntp.sync.active"]).toBe("false")
      expect(hosts[1].calls).toEqual([])
    },
  )

  // The review of this deploy: the custom lines stay, and one for a domain the
  // check asks for does not show that DNS is broken.
  it("goes on after a Pi-hole with a rule of its own for one of the check's domains", () => {
    const { status, output, hosts } = deployInTurn([
      { dnsWithoutUpstream: "cached", dnsWithoutUpstreamFor: "example.com" },
      { dnsWithoutUpstream: "blocked", dnsWithoutUpstreamFor: "example.com" },
      {
        dnsWithoutUpstream: "authoritative",
        dnsWithoutUpstreamFor: "iana.org",
      },
      {},
    ])

    expect(output).not.toMatch(/(failed|unreachable)=[1-9]/)
    expect(status).toBe(0)
    expect(hosts[3].settings["ntp.sync.active"]).toBe("false")
  })

  // A dry run is for looking: it opens no session on a Pi-hole and changes none.
  it("reads the settings files and nothing else in a dry run", () => {
    const { status, output, hosts } = deployBoth(
      { ftlSettings: settingsWith("right"), webPassword: "hunter2" },
      ["--check"],
    )

    expect(output).not.toMatch(/(failed|unreachable)=[1-9]/)
    expect(status).toBe(0)
    hosts.forEach(({ calls }) => {
      expect(calls).toContain("pihole-FTL --config ntp.sync.active")
      expect(
        calls.filter(
          (c) =>
            !/^(pihole-FTL --config \S+|systemctl (show|is-|--version).*)$/.test(
              c,
            ),
        ),
      ).toEqual([])
    })
  })
})

describePlays("a fresh host", () => {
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

describePlays("a half installed host", () => {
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

// The ask: the update play adds the block lists the deploy adds. Its own two
// HaGeZi addresses answered 404.
describePlays("the update play", () => {
  const addedLists = ({ calls }: { calls: string[] }) =>
    calls.flatMap((c) => /INTO adlist .* VALUES \('(.*?)'/.exec(c)?.[1] ?? [])

  it("adds the same block lists as the deploy", () => {
    const play = readPlay("update")
    const host = makeHost({ host: "installed" })
    const run = runHosts(
      {
        ...play,
        ...here,
        // Ansible waits this long before it looks at a gravity run at all.
        tasks: play.tasks.map((task: object) =>
          "poll" in task ? { ...task, poll: 1 } : task,
        ),
      },
      [host],
      {},
      { name: "update" },
    )

    expect(run.output).toContain("failed=0")
    expect(run.status).toBe(0)
    const added = addedLists(host.result())
    expect(added).not.toEqual([])
    expect(added).toEqual(addedLists(runPlay({ host: "installed" })))
  })
})

// The rule, from the ask: the DNS records play ends well only when the running
// Pi-hole has exactly the requested records, whatever it and its settings file had
// before. It writes nothing else, and names the reason when it fails.
describePlays("the DNS records play", () => {
  const records = printedList(homeNames)
  const old = "[ 100.64.0.9 ha.smith-simms.family, 10.0.0.9 printer.lan ]"
  const inFile = [
    "[]",
    records,
    old,
    printedList([...homeNames, "10.0.0.9 printer.lan"]),
  ]
  const inRunning = [records, old]
  const notTaken =
    "the running Pi-hole does not take dns.hosts from pihole.toml"
  // what Pi-hole does with a write, and the reason to fail when it had other records
  const writes: [string, Partial<Options>, string][] = [
    ["takes it", {}, ""],
    ["never takes it", { ftlIgnores: "dns.hosts" }, notTaken],
    ["drops it once", { ftlDrops: { key: "dns.hosts", writes: 1 } }, ""],
    [
      "drops it once, before it is read",
      { ftlDrops: { key: "dns.hosts", writes: 1, unread: true } },
      "",
    ],
    [
      "always drops it",
      { ftlDrops: { key: "dns.hosts", writes: 100 } },
      "pihole.toml does not keep dns.hosts",
    ],
  ]
  const passwords: [string | undefined, string][] = [
    ["hunter2", ""],
    [
      "correct-horse",
      "the web interface does not accept the configured password (HTTP status 401, password incorrect)",
    ],
    [undefined, "the web interface asks for no password"],
  ]
  const starts = inFile.flatMap((file) =>
    inRunning.flatMap((running) =>
      writes.flatMap(([pihole, options, refusal]) =>
        passwords.map(([webPassword, signIn]) => ({
          start: { file, running, pihole, webPassword },
          options,
          says: signIn || (running === records ? "" : refusal),
        })),
      ),
    ),
  )

  it(`confirms the records from the running Pi-hole, from each of ${starts.length} start states`, () => {
    const hosts = starts.map(({ start, options }, n) =>
      makeHost(
        {
          host: "installed",
          webPassword: start.webPassword,
          ftlSettings: { "dns.hosts": start.file },
          ftlRunning: { "dns.hosts": start.running },
          // the play does not need the custom lines, so their form is no reason to fail
          tomlByHand: n % 2 ? "dotted" : undefined,
          ...options,
        },
        n,
      ),
    )
    const run = runHosts(
      { ...readPlay("dns-records"), ...here },
      hosts,
      { dnsHosts: homeNames, pihole_ftl_max_rounds: 4 },
      { name: "dns-records" },
    )

    const reasons = Object.fromEntries(
      [
        // a failed assert has its result on several lines
        ...run.output.matchAll(
          /^fatal: \[host-(\d+)\]: FAILED! => (\{.+\}|\{\n[^]*?\n\})$/gm,
        ),
      ].map(([, n, result]) => [n, JSON.parse(result).msg as string]),
    )
    // Ansible's own count for each host, so a host it never finished has none
    const failed = Object.fromEntries(
      [
        ...run.output.matchAll(
          /^host-(\d+) .*\bunreachable=(\d+) +failed=(\d+)/gm,
        ),
      ].map(([, n, unreachable, tasks]) => [
        n,
        Number(unreachable) + Number(tasks) > 0,
      ]),
    )
    expect(
      hosts.map((host, n) => {
        const { calls, running, webPassword } = host.result()
        const written = calls.filter((c) =>
          /^pihole-FTL --config \S+ ./.test(c),
        )
        const lastWrite = calls.lastIndexOf(written[written.length - 1])
        return {
          start: { ...starts[n].start, webPassword },
          failed: failed[n],
          says: (reasons[n] ?? "").replace(/^after \d rounds?, /, ""),
          confirmed:
            running["dns.hosts"] === records &&
            calls.lastIndexOf("api config") > lastWrite,
          written: [...new Set(written.map((c) => c.split(" ")[2]))],
          passwordWrites: calls.filter((c) => c === "pihole setpassword")
            .length,
          refusedSignIns:
            webPassword === "hunter2"
              ? 0
              : calls.filter((c) => c === "api login").length,
        }
      }),
    ).toEqual(
      starts.map(({ start, says }) => ({
        start,
        failed: says !== "",
        says,
        confirmed: says === "",
        written: ["dns.hosts"],
        passwordWrites: 0,
        refusedSignIns: start.webPassword === "hunter2" ? 0 : 1,
      })),
    )
  })
})
