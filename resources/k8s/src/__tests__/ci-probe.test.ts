import { spawnSync } from "node:child_process"
import path from "node:path"

// HOO-706 and the router-proof direction require both layers and reachable controls.
test("the runner and host probes exercise isolated TCP paths", () => {
  const arc = path.join(__dirname, "../../../../infrastructure/base/arc")
  const image = `ci-probe-test-${process.pid}`
  const build = spawnSync(
    "docker",
    [
      "build",
      "--quiet",
      "--tag",
      image,
      "--file",
      path.join(arc, "tests/Dockerfile.probe"),
      path.join(arc, "tests"),
    ],
    { encoding: "utf8", timeout: 180000 },
  )
  expect({ status: build.status, stderr: build.stderr }).toEqual({
    status: 0,
    stderr: expect.any(String),
  })
  try {
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--cap-add",
        "NET_ADMIN",
        "-v",
        `${arc}:/arc:ro`,
        "--entrypoint",
        "python3",
        image,
        "/arc/tests/probe-test.py",
      ],
      { encoding: "utf8", timeout: 60000 },
    )
    expect({ status: result.status, stderr: result.stderr }).toEqual({
      status: 0,
      stderr: expect.stringMatching(/Ran 4 tests in [\d.]+s\n\nOK\n$/),
    })
  } finally {
    spawnSync("docker", ["image", "rm", image], { encoding: "utf8" })
  }
}, 245000)
