import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Bounded checks of the two rules that decide whether anything may change, run on the
// task files the playbooks import.
//
//   provision writes nothing unless the CI node and pve-next are online members of
//   one quorate cluster, and the play runs on the CI node.
//
//   deploy never replaces k3s with an older version, another major version or a
//   version more than one minor ahead of the one installed.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-ci-gates-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Runs a task file once per case in one play, and says which cases it let through. */
const accepted = (
  taskFile: string,
  cases: Record<string, unknown>[],
  env: Record<string, string> = {},
): boolean[] => {
  const dir = fs.mkdtempSync(path.join(tmp, "run-"))
  const results = path.join(dir, "results.json")
  fs.writeFileSync(
    path.join(dir, "case.yml"),
    JSON.stringify([
      {
        block: [
          {
            "ansible.builtin.include_tasks": taskFile,
            vars: Object.fromEntries(
              Object.keys(cases[0]).map((name) => [name, `{{ case.${name} }}`]),
            ),
          },
          {
            "ansible.builtin.set_fact": { results: "{{ results + [true] }}" },
          },
        ],
        rescue: [
          {
            "ansible.builtin.set_fact": { results: "{{ results + [false] }}" },
          },
        ],
      },
    ]),
  )
  const playbook = path.join(dir, "play.yml")
  fs.writeFileSync(
    playbook,
    JSON.stringify([
      {
        hosts: "all",
        gather_facts: false,
        vars: { results: [] },
        tasks: [
          {
            "ansible.builtin.include_tasks": "case.yml",
            loop: "{{ cases }}",
            loop_control: { loop_var: "case" },
          },
          {
            "ansible.builtin.copy": {
              content: "{{ results | to_json }}",
              dest: results,
            },
          },
        ],
      },
    ]),
  )
  const run = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      playbook,
      "-e",
      JSON.stringify({ ansible_connection: "local", cases }),
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ANSIBLE_LOCALHOST_WARNING: "False", ...env },
    },
  )
  if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`)
  return JSON.parse(fs.readFileSync(results, "utf8"))
}

describe("the cluster gate", () => {
  const clusters = [undefined, 0, 1]
  const members = [
    undefined,
    { local: 0, online: 0 },
    { local: 0, online: 1 },
    { local: 1, online: 1 },
  ]

  it("lets provision through only for a joined node", () => {
    const states = clusters.flatMap((quorate) =>
      members.flatMap((existing) =>
        members.map((ciNode) => ({ quorate, existing, ciNode })),
      ),
    )
    // A pvesh that prints the status file of the case at hand.
    const bin = fs.mkdtempSync(path.join(tmp, "bin-"))
    fs.writeFileSync(
      path.join(bin, "pvesh"),
      `#!/bin/sh\ncat "${bin}/status-$STANDIN_CASE.json"\n`,
      { mode: 0o755 },
    )
    states.forEach(({ quorate, existing, ciNode }, index) => {
      fs.writeFileSync(
        path.join(bin, `status-${index}.json`),
        JSON.stringify([
          ...(quorate === undefined ? [] : [{ type: "cluster", quorate }]),
          ...(existing
            ? [{ type: "node", name: "pve-next", ...existing }]
            : []),
          ...(ciNode ? [{ type: "node", name: "node-b", ...ciNode }] : []),
        ]),
      )
    })
    const wrapper = path.join(bin, "gate.yml")
    fs.writeFileSync(
      wrapper,
      JSON.stringify([
        {
          "ansible.builtin.include_tasks": path.join(
            __dirname,
            "../provision/tasks/cluster-gate.yml",
          ),
          args: { apply: { environment: { STANDIN_CASE: "{{ index }}" } } },
        },
      ]),
    )

    const results = accepted(
      wrapper,
      states.map((_state, index) => ({
        index,
        pve_node: "node-b",
        cluster_node: "pve-next",
      })),
      { PATH: `${bin}:${process.env.PATH}` },
    )

    const joined = states.map(
      ({ quorate, existing, ciNode }) =>
        quorate === 1 &&
        existing?.online === 1 &&
        existing.local === 0 &&
        ciNode?.online === 1 &&
        ciNode.local === 1,
    )
    expect(results).toHaveLength(48)
    expect(states.filter((_state, i) => results[i])).toEqual(
      states.filter((_state, i) => joined[i]),
    )
  }, 120000)
})

describe("the k3s version gate", () => {
  const versions = [
    "v1.35.9+k3s1",
    "v1.36.8+k3s1",
    "v1.36.10+k3s1",
    "v1.37.0+k3s1",
    "v1.37.4+k3s1",
    "v1.37.4+k3s2",
    "v1.38.1+k3s1",
    "v1.39.0+k3s1",
    "v2.37.4+k3s1",
  ]
  const parts = (version: string) =>
    version
      .match(/^v(\d+)\.(\d+)\.(\d+)\+k3s(\d+)$/)!
      .slice(1)
      .map(Number)

  it("lets a pin through only when it follows the installed version", () => {
    const pairs = [undefined, ...versions].flatMap((installed) =>
      versions.map((pin) => ({ installed, pin })),
    )

    const results = accepted(
      path.join(__dirname, "../deployment/tasks/version-gate.yml"),
      pairs.map(({ installed, pin }, index) => {
        const state_dir = path.join(tmp, `installed-${index}`)
        fs.mkdirSync(state_dir)
        if (installed) {
          fs.writeFileSync(path.join(state_dir, "k3s-version"), installed)
        }
        return { state_dir, k3s_version: pin }
      }),
    )

    const follows = pairs.map(({ installed, pin }) => {
      if (!installed) return true
      const [major, minor, patch, build] = parts(installed)
      const next = parts(pin)
      const older = (next[1] - minor || next[2] - patch || next[3] - build) < 0
      return next[0] === major && !older && next[1] - minor <= 1
    })
    expect(results).toHaveLength(90)
    expect(pairs.filter((_pair, i) => results[i])).toEqual(
      pairs.filter((_pair, i) => follows[i]),
    )
  }, 180000)
})
