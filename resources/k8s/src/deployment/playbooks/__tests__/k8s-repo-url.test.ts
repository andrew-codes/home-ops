import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const playbooks = path.join(__dirname, "..")
const varsFile = path.join(playbooks, "..", "vars", "kube-version.yml")

type Task = { name?: string; [module: string]: unknown }
type Play = { tasks: Task[] }

const task = (playbook: string, name: string): Record<string, string> => {
  const plays = parse(
    fs.readFileSync(path.join(playbooks, playbook), "utf8"),
  ) as Play[]
  const found = plays.flatMap((play) => play.tasks).find((t) => t.name === name)
  if (!found) throw new Error(`${playbook} has no task named "${name}"`)
  const [module] = Object.keys(found).filter((key) => key !== "name")
  return found[module] as Record<string, string>
}

// Renders the task parameter with ansible's own templating and the real
// kube-version.yml vars, the way the playbook run would see it.
const render = (template: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-repo-url-"))
  try {
    const file = path.join(dir, "render.yml")
    fs.writeFileSync(
      file,
      JSON.stringify([
        {
          hosts: "localhost",
          connection: "local",
          gather_facts: false,
          vars_files: [varsFile],
          tasks: [{ debug: { msg: template } }],
        },
      ]),
    )
    const result = spawnSync("ansible-playbook", [file], {
      encoding: "utf8",
      env: {
        ...process.env,
        ANSIBLE_STDOUT_CALLBACK: "json",
        ANSIBLE_LOCALHOST_WARNING: "false",
        ANSIBLE_INVENTORY_UNPARSED_WARNING: "false",
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    })
    const out = JSON.parse(result.stdout)
    return out.plays[0].tasks[0].hosts.localhost.msg
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// The Kubernetes package repositories are published under /v<minor>/ (for
// example https://pkgs.k8s.io/core:/stable:/v1.32/deb/Release.key). Without the
// v the CDN answers 403 AccessDenied, which broke the first deploy on a fresh VM.
const keyUrl = "https://pkgs.k8s.io/core:/stable:/v1.32/deb/Release.key"
const repoLine =
  "deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/v1.32/deb/ /"

const suite = needsAnsible(describe)
suite.each(["prepare.yml", "upgrade-k8s.yml"])("%s", (playbook) => {
  it("fetches the signing key from the v-prefixed repository path", () => {
    expect(render(task(playbook, "Add k8s GPG key").url)).toBe(keyUrl)
  })

  it("adds the apt repository from the v-prefixed repository path", () => {
    expect(render(task(playbook, "Add Kubernetes Repository").repo)).toBe(
      repoLine,
    )
  })
})
