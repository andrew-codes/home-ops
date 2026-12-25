import { spawnSync } from "node:child_process"
import path from "node:path"

// The plan the user approved: "a filter on that node keeps the machine from its
// neighbours", checked "in an isolated network with each rule removed once".
// filter_lab.py holds the probes.
test("the node filter keeps the VM to the router", () => {
  const image = `windows-ci-filter-test-${process.pid}`
  const build = spawnSync(
    "docker",
    [
      "build",
      "--quiet",
      "--tag",
      image,
      "--file",
      path.join(__dirname, "Dockerfile.filter"),
      __dirname,
    ],
    { encoding: "utf8", timeout: 180_000 },
  )
  expect({ status: build.status, stderr: build.stderr }).toEqual({
    status: 0,
    stderr: expect.any(String),
  })
  try {
    // Privileged for its own network namespaces; it has no network to reach.
    const result = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--privileged",
        "--network",
        "none",
        "-v",
        `${path.join(__dirname, "../files")}:/filter:ro`,
        "-v",
        `${__dirname}:/lab:ro`,
        image,
        "python3",
        "-B",
        "/lab/filter_lab.py",
      ],
      { encoding: "utf8", timeout: 240_000 },
    )
    expect({
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    }).toEqual({
      status: 0,
      output: expect.stringMatching(/rules removed one at a time.*: OK\n$/),
    })
  } finally {
    spawnSync("docker", ["image", "rm", image], { encoding: "utf8" })
  }
}, 430_000)
