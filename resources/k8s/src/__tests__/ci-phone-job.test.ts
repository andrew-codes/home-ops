import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const root = path.join(__dirname, "../../../..")

// HOO-1045 requires one inventory, bracketing controls and cleanup on failure.
test("CI isolation success and stop paths", () => {
  const script = path.join(
    root,
    "infrastructure/base/arc/isolation-job/tests/rehearse.sh",
  )
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    timeout: 240_000,
  })
  expect({ status: result.status, stderr: result.stderr }).toEqual({
    status: 0,
    stderr: expect.stringMatching(/Ran [1-9]\d* tests in [\d.]+s\n\nOK\n$/),
  })
}, 245_000)

// HOO-1198: "the isolation program and its rehearsal need Ruby, which firstmate does not have". kubectl reads the
// runner template instead, and must read it as another YAML reader does.
test("reads the pinned runner template with kubectl alone", () => {
  const manifest = path.join(
    root,
    "infrastructure/base/arc/helm-release-runner-set.yaml",
  )
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ci-template-"))
  const kubeconfig = path.join(folder, "kubeconfig")
  fs.writeFileSync(kubeconfig, "")
  try {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, shutil, sys
sys.path.insert(0, "infrastructure/base/arc/isolation-job")
import runner
base = [shutil.which("kubectl") or "/no-kubectl", "--kubeconfig", sys.argv[1], "--namespace", "arc-runners"]
print(json.dumps(runner.template(base, ".")))`,
        kubeconfig,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, HOME: folder, KUBECONFIG: kubeconfig },
      },
    )
    expect({ status: result.status, stderr: result.stderr }).toEqual({
      status: 0,
      stderr: "",
    })
    expect(JSON.parse(result.stdout)).toEqual(
      parse(fs.readFileSync(manifest, "utf8")).spec.values.template.spec,
    )
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
})
