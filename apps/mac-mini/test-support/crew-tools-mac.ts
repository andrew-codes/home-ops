import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import path from "node:path"

const part = path.join(__dirname, "..", "src", "deployment", "part.yml")

export const itemFile =
  "home/Library/LaunchAgents/com.mac-mini.docker-desktop.plist"

// A whole play gets the test's home and stand-ins, so a check that skips the login shell still never reads the
// home or the Docker socket of the computer that runs the test. That computer can name a Corepack cache of its
// own. Here it names a disposable one, which nothing may write.
export const inheritedCache = "inherited-cache"
export const crewToolsEnvironment = (root: string) => ({
  ...process.env,
  ANSIBLE_NOCOLOR: "1",
  ANSIBLE_FORCE_COLOR: "0",
  HOME: path.join(root, "home"),
  COREPACK_HOME: path.join(root, inheritedCache),
  CREW_TOOLS_STAND_IN: path.join(root, "state"),
  PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
})

// Runs the real part on the Mac that crew-tools-stand-in.sh laid out in `root`.
export const deployCrewTools = (root: string) => {
  writeFileSync(path.join(root, "state", "calls"), "")
  return spawnSync(
    "ansible-playbook",
    [
      "-c",
      "local",
      "-i",
      "localhost,",
      "-e",
      JSON.stringify({
        mac_mini_part: "crew-tools",
        admin_username: "andrew",
        admin_home: path.join(root, "home"),
        crew_tools_shell: path.join(root, "shell"),
        devtools_homebrew: path.join(root, "bin", "brew"),
        ansible_remote_tmp: path.join(root, "remote"),
      }),
      part,
    ],
    { encoding: "utf8", env: crewToolsEnvironment(root) },
  )
}
