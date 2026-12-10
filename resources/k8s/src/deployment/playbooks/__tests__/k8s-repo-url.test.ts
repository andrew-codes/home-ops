import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const playbooks = path.join(__dirname, "..")
const varsFile = path.join(playbooks, "..", "vars", "kube-version.yml")

// The Kubernetes package repositories are published under /v<minor>/ (for
// example https://pkgs.k8s.io/core:/stable:/v1.32/deb/Release.key). Without the
// v the CDN answers 403 AccessDenied, which broke the first deploy on a fresh VM.
const pkgsUrls = (playbook: string): string[] =>
  fs
    .readFileSync(path.join(playbooks, playbook), "utf8")
    .split("\n")
    .flatMap(
      (line) =>
        line.match(
          /https:\/\/pkgs\.k8s\.io\/.*?\/deb\/(Release\.key)?(?=["\s])/g,
        ) ?? [],
    )

const render = (template: string): string => {
  const result = spawnSync(
    "ansible",
    [
      "localhost",
      "-m",
      "debug",
      "-a",
      `msg='${template}'`,
      "-e",
      `@${varsFile}`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ANSIBLE_LOCALHOST_WARNING: "false" },
    },
  )
  const match = /"msg": "(.*)"/.exec(result.stdout)
  if (!match)
    throw new Error(
      `could not render ${template}: ${result.stdout}${result.stderr}`,
    )
  return match[1]
}

describe.each(["prepare.yml", "upgrade-k8s.yml"])("%s", (playbook) => {
  const urls = pkgsUrls(playbook)

  it("adds the Kubernetes key and repository", () => {
    expect(urls).toHaveLength(2)
  })

  it.each(urls)("renders %s under the v-prefixed minor", (url) => {
    expect(render(url)).toMatch(
      /^https:\/\/pkgs\.k8s\.io\/core:\/stable:\/v\d+\.\d+\/deb\/(Release\.key)?/,
    )
  })
})
