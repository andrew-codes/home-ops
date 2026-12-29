// Intent (the task's goal and the approved plan): the Ansible play installs a
// runner that is off by default; once enabled, each requesting computer reaches
// only the one forced command, the service alone can read its token, and it can
// connect to nothing but 1Password.
//
// The journey runs the real play against a disposable systemd container with
// disposable keys, a disposable certificate and a stand-in `op`. Two more
// containers stand in for 1Password and for the DNS server that answers its
// name, so nothing here reaches 1Password's service. The play downloads the
// pinned programs, `op` among them, from their public download servers. The
// journey needs Docker, Ansible, kubeseal, openssl and ssh.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { canonical } from "../src/runner/canonical.mts"
import {
  artifactDigest,
  certificateDigest,
  recipeDigest,
} from "../src/runner/policy.mts"
import {
  DECISION_DOMAIN,
  digest,
  GRANT_DOMAIN,
  PROTOCOL,
  signMessage,
} from "../src/runner/protocol.mts"
import { committedRecipe, SOURCE, TOKEN } from "./harness.mts"

const UBUNTU =
  "ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18"
// Images carry the run's own name too, so that runs side by side do not remove
// each other's.
const NAME = `ops-runner-journey-${process.pid}`
const IMAGE = `${NAME}-host`
const STAND_IN_IMAGE = `${NAME}-stand-in`
const ONEPASSWORD = `${NAME}-1password`
const DNS = `${NAME}-dns`
const REQUESTERS = ["andrew-mbp", "firstmate", "windows-dev", "mac-mini"]
const playbook = path.join(SOURCE, "..", "deployment", "deploy.yml")

const root = mkdtempSync(path.join(tmpdir(), "ops-runner-journey-"))
const at = (name: string) => path.join(root, name)
const step = (text: string) => console.log(`\n== ${text}`)

const run = (
  command: string,
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv } = {},
) =>
  execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    // A play cut off by its own firewall would otherwise never return.
    timeout: 600_000,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  })
const attempt = (command: string, args: string[], input = "") =>
  spawnSync(command, args, { encoding: "utf8", input, timeout: 60_000 })
const inside = (...args: string[]) => run("docker", ["exec", NAME, ...args])
const attemptInside = (...args: string[]) =>
  attempt("docker", ["exec", NAME, ...args])

try {
  step("Build and start a disposable systemd host")
  run("docker", ["build", "--quiet", "--tag", IMAGE, "-"], {
    input: `FROM ${UBUNTU}
RUN apt-get update && apt-get install -y systemd systemd-sysv openssh-server python3 sudo curl
RUN useradd -m -s /bin/bash admin && echo 'admin ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/admin
RUN systemctl mask systemd-udevd.service systemd-udevd-kernel.socket systemd-udevd-control.socket \\
    systemd-modules-load.service systemd-sysctl.service getty.target systemd-resolved.service
STOPSIGNAL SIGRTMIN+3
# As on a real host. With a private root mount, systemd hands a unit no credentials.
CMD ["/bin/sh", "-c", "mount --make-rshared / && exec /sbin/init"]
`,
  })
  run("docker", [
    "run",
    "--detach",
    "--name",
    NAME,
    "--cap-add=SYS_ADMIN",
    "--cap-add=NET_ADMIN",
    "--security-opt=seccomp=unconfined",
    "--security-opt=apparmor=unconfined",
    // systemd needs to write its own control group, inside this private tree.
    "--security-opt=writable-cgroups=true",
    "--tmpfs=/run",
    "--tmpfs=/run/lock",
    "--cgroupns=private",
    IMAGE,
  ])
  const network = (container: string, field: "IPAddress" | "Gateway") =>
    run("docker", [
      "inspect",
      "--format",
      `{{range .NetworkSettings.Networks}}{{.${field}}}{{end}}`,
      container,
    ]).trim()
  const address = network(NAME, "IPAddress")
  const gateway = network(NAME, "Gateway")

  step("Start the stand-ins for 1Password and for the DNS server")
  run("docker", ["build", "--quiet", "--tag", STAND_IN_IMAGE, "-"], {
    input: `FROM ${UBUNTU}
RUN apt-get update && apt-get install -y dnsmasq openssl
RUN openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=stand-in -keyout /key.pem -out /cert.pem
`,
  })
  run("docker", [
    "run",
    "--detach",
    "--name",
    ONEPASSWORD,
    STAND_IN_IMAGE,
    ..."openssl s_server -www -accept 443 -key /key.pem -cert /cert.pem".split(
      " ",
    ),
  ])
  const onepassword = network(ONEPASSWORD, "IPAddress")
  run("docker", [
    "run",
    "--detach",
    "--name",
    DNS,
    STAND_IN_IMAGE,
    "dnsmasq",
    "--keep-in-foreground",
    "--log-facility=-",
    "--log-queries",
    `--address=/1password.com/${onepassword}`,
    // Keeps every question about this domain here, whatever record it asks for.
    // Other names, such as the package mirrors, are passed on.
    "--local=/1password.com/",
  ])
  // In a container of its own, so that the firewall can refuse the service its
  // DNS server while it allows 1Password's address.
  const dns = network(DNS, "IPAddress")

  for (const id of ["admin", ...REQUESTERS])
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", at(id)])
  inside("install", "-d", "-o", "admin", "-m", "700", "/home/admin/.ssh")
  run("docker", [
    "cp",
    at("admin.pub"),
    `${NAME}:/home/admin/.ssh/authorized_keys`,
  ])
  inside("chown", "admin", "/home/admin/.ssh/authorized_keys")
  inside("systemctl", "start", "ssh")

  run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:4096",
    "-nodes",
    "-keyout",
    at("sealing.key"),
    "-out",
    at("sealing.pem"),
    "-days",
    "1",
    "-subj",
    "/CN=disposable",
  ])
  writeFileSync(
    at("op"),
    `#!/bin/sh
[ "$OP_SERVICE_ACCOUNT_TOKEN" = "${TOKEN}" ] || exit 9
echo "$4" >> /var/lib/ops-runner/reads
printf 'disposable-%s-MARKER' "\${4##*/}"
`,
  )
  chmodSync(at("op"), 0o755)
  const recipe = {
    ...committedRecipe,
    certificateSha256: certificateDigest(readFileSync(at("sealing.pem"))),
    artifactSha256: artifactDigest(SOURCE),
    opSha256: digest(readFileSync(at("op"))),
  }
  writeFileSync(at("recipe.json"), JSON.stringify(recipe))

  const key = (id: string) => readFileSync(at(`${id}.pub`), "utf8").trim()
  const play = (vars: Record<string, unknown>) => {
    const output = run(
      "ansible-playbook",
      [
        "--inventory",
        `${address},`,
        "--private-key",
        at("admin"),
        "--extra-vars",
        JSON.stringify(vars),
        playbook,
      ],
      {
        env: {
          ...process.env,
          ANSIBLE_HOST_KEY_CHECKING: "False",
          ANSIBLE_SSH_COMMON_ARGS: "-o UserKnownHostsFile=/dev/null",
        },
      },
    )
    const recap = output.match(/PLAY RECAP[\s\S]*/)![0].trim()
    console.log(recap)
    // Names each task that changed the host, for a redeploy that should not.
    for (const block of output.split("\nTASK [").slice(1))
      if (/^changed: /m.test(block))
        console.log(`changed: ${block.slice(0, block.indexOf("]"))}`)
    return recap
  }
  const enabled = {
    ansible_user: "admin",
    ops_runner_enabled: true,
    ops_runner_requesters: REQUESTERS.map((id) => ({ id, key: key(id) })),
    ops_runner_ssh_sources: [`${gateway}/32`],
    ops_runner_upstream_dns: dns,
    ops_runner_clock_synced: "/run/ops-runner-clock",
    ops_runner_recipe: at("recipe.json"),
    ops_runner_certificate: at("sealing.pem"),
    ops_runner_op_file: at("op"),
  }

  step("The committed defaults change nothing")
  // No host line in the recap: not one task ran.
  assert.doesNotMatch(play({ ansible_user: "admin" }), /changed=|ok=/)
  assert.notEqual(attemptInside("test", "-e", "/opt/ops-runner").status, 0)
  assert.notEqual(attemptInside("id", "opsrunner").status, 0)

  step("Enabled but not serving: installed, stopped")
  inside("touch", "/run/ops-runner-clock")
  play(enabled)
  const stopped = attemptInside("systemctl", "is-active", "ops-runner")
  assert.equal(stopped.stdout.trim(), "inactive")

  step("The recipe's digest of the 1Password CLI matches the pinned download")
  // The run installs a stand-in `op`, so only this compares the real program.
  const [pinned] = inside(
    "sh",
    "-c",
    "unzip -p /opt/ops-runner/download/op_linux_amd64_v*.zip op | sha256sum",
  ).split(" ")
  assert.equal(pinned, committedRecipe.opSha256)
  console.log(`op in the download: ${pinned}`)

  step("With a disposable token, serving")
  run(
    "docker",
    [
      "exec",
      "-i",
      NAME,
      "sh",
      "-c",
      "umask 077; cat > /etc/ops-runner/op-token",
    ],
    { input: `${TOKEN}\n` },
  )
  play({ ...enabled, ops_runner_serving: true })
  inside("systemctl", "is-active", "ops-runner")
  console.log("ops-runner is active")
  step("A second deploy changes nothing")
  assert.match(play({ ...enabled, ops_runner_serving: true }), /changed=0 /)

  const phone = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const authority = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  for (const [name, pair] of Object.entries({ phone, authority })) {
    writeFileSync(
      at(`${name}-approval.pub`),
      pair.publicKey.export({ type: "spki", format: "pem" }),
      { mode: 0o644 },
    )
    run("docker", [
      "cp",
      at(`${name}-approval.pub`),
      `${NAME}:/etc/ops-runner/${name}.pub`,
    ])
    inside("chmod", "644", `/etc/ops-runner/${name}.pub`)
  }
  const admin = (...args: string[]) =>
    inside("/usr/local/sbin/ops-runner-admin", ...args)
  admin("approver-add", "phone", "1", "/etc/ops-runner/phone.pub")

  const ssh = (id: string, ...args: string[]) => [
    "-i",
    at(id),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "LogLevel=ERROR",
    ...args,
  ]
  const replies: string[] = []
  const send = (
    id: string,
    body: Record<string, unknown>,
    ...command: string[]
  ) => {
    const result = attempt(
      "ssh",
      ssh(id, `opsclient@${address}`, ...command),
      canonical({ protocol: PROTOCOL, ...body } as never),
    )
    replies.push(result.stdout)
    return JSON.parse(result.stdout)
  }
  const inputs = {
    name: recipe.secret.name,
    namespace: recipe.secret.namespace,
  }
  const once = { op: "submit", mode: "once", recipe: recipe.id, inputs }

  step("Each computer's key runs one approved job over SSH")
  for (const id of REQUESTERS) {
    assert.equal(send(id, { op: "hello" }).requester, id)
    const waiting = send(id, once)
    assert.equal(waiting.state, "waiting", JSON.stringify(waiting))
    const job = waiting.job
    const decision = {
      decision: "allow-once",
      home: job.home,
      runner: job.runner,
      jobId: job.jobId,
      jobDigest: digest(canonical(job)),
      nonce: job.nonce,
      expires: job.expires,
      device: "phone",
      generation: 1,
    }
    const done = send(id, {
      op: "decide",
      decision,
      signature: signMessage(DECISION_DOMAIN, decision, phone.privateKey),
    })
    assert.equal(done.state, "completed", JSON.stringify(done))
    const opened = JSON.parse(
      run(
        "kubeseal",
        [
          "--recovery-unseal",
          "--recovery-private-key",
          at("sealing.key"),
          "--format=json",
        ],
        { input: done.result.manifest },
      ),
    )
    assert.equal(
      Buffer.from(opened.data.password, "base64").toString(),
      "disposable-password-MARKER",
    )
    console.log(`${id}: hello, submit, approve, sealed manifest opens`)
  }

  step("A standing grant runs after the service restarts")
  admin("authority-set", "/etc/ops-runner/authority.pub")
  const grant = {
    grantId: "journey",
    policyRevision: 1,
    runner: "home-ops-runner",
    home: "unpaired",
    project: "home-ops",
    requesters: ["firstmate"],
    recipeDigest: recipeDigest(recipe),
    expires: null,
  }
  writeFileSync(
    at("grant.json"),
    canonical({
      grant,
      signature: signMessage(GRANT_DOMAIN, grant, authority.privateKey),
    }),
    { mode: 0o644 },
  )
  run("docker", ["cp", at("grant.json"), `${NAME}:/etc/ops-runner/grant.json`])
  inside("chmod", "644", "/etc/ops-runner/grant.json")
  admin("grant-install", "/etc/ops-runner/grant.json")
  inside("systemctl", "restart", "ops-runner")
  const standing = { ...once, mode: "standing", grant: "journey" }
  assert.equal(send("firstmate", standing).state, "completed")
  assert.equal(send("mac-mini", standing).reason, "scope-mismatch")
  admin("grant-revoke", "journey")
  assert.equal(send("firstmate", standing).reason, "revoked")
  console.log("granted: completed; other computer and revoked: refused")

  step("A requester's key gives no shell, terminal, forwarding or files")
  const probe = send(
    "firstmate",
    { op: "hello" },
    "cat",
    "/etc/ops-runner/op-token",
  )
  assert.equal(probe.requester, "firstmate")
  console.log("asked to cat the token: the forced command answered instead")
  const shell = attempt("ssh", ssh("firstmate", `opsclient@${address}`), "id\n")
  assert.doesNotMatch(shell.stdout, /uid=/)
  console.log(`typed into a shell: ${shell.stdout.trim()}`)
  const forward = attempt(
    "ssh",
    ssh("firstmate", "-W", "127.0.0.1:22", `opsclient@${address}`),
  )
  assert.notEqual(forward.status, 0)
  assert.doesNotMatch(forward.stdout, /SSH-2\.0/)
  console.log(`forwarding: ${forward.stderr.trim().split("\n")[0]}`)
  const sftp = attempt(
    "sftp",
    ssh("firstmate", "-b", "-", `opsclient@${address}`),
    "get /etc/ops-runner/op-token\n",
  )
  assert.notEqual(sftp.status, 0)
  console.log("sftp: refused")
  for (const user of ["opsclient", "admin"]) {
    for (const file of [
      "/etc/ops-runner/op-token",
      "/run/credentials/ops-runner.service/op-token",
      "/var/lib/ops-runner/policy.db",
      "/var/lib/ops-runner/runner-key.pem",
    ]) {
      const read = attemptInside("runuser", "-u", user, "--", "cat", file)
      assert.notEqual(read.status, 0, `${user} read ${file}`)
    }
  }
  console.log("opsclient and an unelevated admin cannot read token or state")

  step("The token and values are in no reply or journal line")
  const journal = inside("journalctl", "--no-pager", "-o", "cat")
  const seen = replies.join("") + journal
  for (const secret of [TOKEN, "disposable-password-MARKER"]) {
    assert.ok(!seen.includes(secret), `${secret} appeared`)
    assert.ok(!seen.includes(Buffer.from(secret).toString("base64")))
  }
  console.log(`${replies.length} replies and the journal searched`)

  step("The service reaches 1Password and nothing else")
  const as = (user: string, ...args: string[]) =>
    attemptInside("runuser", "-u", user, "--", ...args)
  // Looked up and checked before anything connects: a host whose DNS server is
  // set up wrong would otherwise reach the real 1Password.
  const lookUp = (user: string, name: string) => {
    const answer = as(user, "getent", "ahosts", name).stdout
    const addresses = [...new Set(answer.match(/^\S+/gm))]
    assert.ok(addresses.length > 0, `${user} found no address for ${name}`)
    if (name === "my.1password.com")
      assert.equal(addresses.join(), onepassword, `${name} is ${addresses}`)
    return addresses[0]
  }
  // Docker can put a proxy into a container's environment, and curl would then
  // test the way to the proxy.
  const direct = ["--noproxy", "*"]
  const allowed = as(
    "opsrunner",
    "curl",
    "-sS",
    ...direct,
    "--max-time",
    "8",
    // The stand-in signs its own certificate.
    "--insecure",
    "--connect-to",
    `::${lookUp("opsrunner", "my.1password.com")}:`,
    "-o",
    "/dev/null",
    "-w",
    "%{http_code}",
    "https://my.1password.com/",
  )
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.stdout, "200")
  console.log(`service to my.1password.com at ${onepassword}: HTTP 200`)
  for (const [user, name, port] of [
    ["opsrunner", "example.com", "443"],
    ["opsrunner", "my.1password.com", "80"],
    ["opsrunner", "1.1.1.1", "443"],
    ["opsrunner", dns, "443"],
    ["opsclient", "my.1password.com", "443"],
    ["admin", "example.com", "443"],
  ]) {
    // Only a TCP connection, because curl reports a server that stalls in TLS
    // just like a packet that the firewall drops.
    const outcome = as(
      user,
      "python3",
      "-c",
      `import socket, sys
try:
    socket.create_connection(sys.argv[1:], 8)
    print("connected")
except OSError as error:
    print(type(error).__name__)`,
      lookUp(user, name),
      port,
    ).stdout.trim()
    // The firewall drops without an answer. A closed port refuses at once.
    assert.equal(
      outcome,
      "TimeoutError",
      `${user} to ${name} port ${port}: ${outcome}`,
    )
    console.log(`${user} to ${name} port ${port}: no connection`)
  }
  // A refused datagram fails at sendto; an allowed one needs no answer.
  const datagram = (user: string) =>
    attemptInside(
      "runuser",
      "-u",
      user,
      "--",
      "python3",
      "-c",
      "import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b'x', ('1.1.1.1', 123))",
    )
  assert.equal(datagram("systemd-timesync").status, 0)
  assert.notEqual(datagram("opsrunner").status, 0, "opsrunner sent on UDP 123")
  console.log("UDP 123: the time service sends, the runner's service cannot")
  run("docker", [
    "exec",
    "--detach",
    NAME,
    "python3",
    "-m",
    "http.server",
    "8080",
  ])
  inside("sleep", "1")
  inside("curl", "-sS", ...direct, "-o", "/dev/null", "http://127.0.0.1:8080/")
  assert.notEqual(
    attempt("curl", [
      "-sS",
      ...direct,
      "--max-time",
      "5",
      `http://${address}:8080/`,
    ]).status,
    0,
  )
  console.log("inbound port 8080, open on the host itself: no connection")

  step("A removed computer's key no longer logs in")
  play({
    ...enabled,
    ops_runner_serving: true,
    ops_runner_requesters: enabled.ops_runner_requesters.filter(
      (requester) => requester.id !== "windows-dev",
    ),
  })
  const removed = attempt(
    "ssh",
    ssh("windows-dev", `opsclient@${address}`),
    canonical({ op: "hello", protocol: PROTOCOL }),
  )
  assert.equal(removed.status, 255)
  assert.equal(send("andrew-mbp", { op: "hello" }).requester, "andrew-mbp")
  console.log("windows-dev refused; andrew-mbp still answers")

  step("The journey passed")
} catch (error) {
  const failed = error as { stdout?: string; stderr?: string }
  console.error(failed.stdout?.slice(-6000), failed.stderr?.slice(-3000))
  console.error(attemptInside("journalctl", "-n", "60", "--no-pager").stdout)
  for (const name of [ONEPASSWORD, DNS]) {
    const log = attempt("docker", ["logs", "--tail", "40", name])
    console.error(`${name}:\n${log.stdout}${log.stderr}`)
  }
  throw error
} finally {
  spawnSync("docker", ["rm", "--force", "--volumes", NAME, ONEPASSWORD, DNS])
  spawnSync("docker", ["image", "rm", "--force", IMAGE, STAND_IN_IMAGE])
  rmSync(root, { recursive: true, force: true })
}
