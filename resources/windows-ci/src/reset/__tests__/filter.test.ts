import { execFile, spawnSync } from "node:child_process"
import path from "node:path"

// The plan the user approved: "a filter on that node keeps the machine from its
// neighbours", checked "in an isolated network with each rule removed once".
// filter_lab.py holds the probes.
const lab = (image: string, bridge: string) =>
  new Promise<{ status: unknown; output: string }>((resolve) => {
    // Privileged for its own network namespaces; it has no network to reach.
    execFile(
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
        bridge,
      ],
      { encoding: "utf8", timeout: 280_000 },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (error.code ?? error.signal) : 0,
          output: `${stdout}${stderr}`,
        }),
    )
  })

test("the node filter keeps the VM to the router, on both bridges", async () => {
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
    const results = await Promise.all(
      ["vlan-aware", "per-vlan"].map((bridge) => lab(image, bridge)),
    )
    for (const result of results) {
      expect(result).toEqual({
        status: 0,
        output: expect.stringMatching(/rules removed one at a time.*: OK\n$/),
      })
    }
  } finally {
    spawnSync("docker", ["image", "rm", image], { encoding: "utf8" })
  }
}, 470_000)
