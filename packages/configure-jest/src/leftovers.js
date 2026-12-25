const { spawnSync } = require("child_process")
const path = require("path")

const besideThisPackage = path.join(
  __dirname,
  "../../test-leftovers/leftovers.py",
)
// Yarn loads this package from a virtual path, which exists for node alone and not for python3.
const script = process.versions.pnp
  ? require("pnpapi").resolveVirtual(besideThisPackage) || besideThisPackage
  : besideThisPackage

/** Begins or ends the test run that this process owns, and returns what the script prints. */
const leftovers = (action) => {
  // The script reads process start times from /proc or ps, which Windows does not have.
  if (process.platform === "win32") return ""
  const { error, status, stdout, stderr } = spawnSync(
    "python3",
    ["-I", script, action, String(process.pid)],
    { encoding: "utf8" },
  )
  if (error) throw error
  process.stderr.write(stderr)
  if (status !== 0) throw new Error(`${script} ${action} failed`)
  return stdout
}

module.exports = { leftovers }
