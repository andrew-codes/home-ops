import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const deployment = path.join(__dirname, "..", "src", "deployment")
const part = path.join(deployment, "part.yml")
const standIn = path.join(
  __dirname,
  "..",
  "scripts",
  "__tests__",
  "fixtures",
  "unreal-tools-stand-in.sh",
)

/** Lays out a stand-in Mac in `root`; fixtures/unreal-tools-stand-in.sh lists the words for its state. */
export const layOutUnrealMac = (root: string, state: string[]) => {
  mkdirSync(root, { recursive: true })
  execFileSync(standIn, ["setup", root, ...state])
}

export const layOutArchive = (
  file: string,
  signer: "apple" | "developer" | "unsigned",
  app: string,
  version: string,
) => execFileSync(standIn, ["archive", file, signer, app, version])

/** The deploy's variables that name a place on the Mac, for the stand-in Mac in `root`, and the tests' own versions. */
export const unrealToolsVars = (root: string) => ({
  xcode_version: "27.3",
  pillow_version: "13.0.0",
  numpy_version: "2.5.5",
  python_package_index: `file://${root}/packages`,
  admin_home: `${root}/home`,
  epic_launcher_app: `${root}/Applications/Epic Games Launcher.app`,
  xcode_app: `${root}/Applications/Xcode.app`,
  command_line_tools: `${root}/CommandLineTools`,
  command_line_tools_marker: `${root}/tmp/command-line-tools-marker`,
  devtools_homebrew: `${root}/bin/brew`,
  unreal_python_folder: `${root}/home/.local/share/mac-mini/python`,
})

export type Mac = { root: string; xip?: string }
export type Outcome = {
  failed: boolean
  changed: number
  message: string
  calls: string[]
}

/**
 * Runs the real part once on every stand-in Mac, each a host of its own with its own python3, as macOS has. With
 * `commandLineTools` it runs what the full deploy does for the command line tools instead, on one Mac.
 */
export const deployUnrealTools = (
  folder: string,
  macs: Record<string, Mac>,
  {
    minutes = 1,
    notes,
    commandLineTools = false,
  }: { minutes?: number; notes?: string; commandLineTools?: boolean } = {},
): Record<string, Outcome> => {
  const bootstrap = path.join(folder, "bootstrap.json")
  writeFileSync(
    bootstrap,
    JSON.stringify([
      {
        hosts: "all",
        gather_facts: false,
        vars_files: [path.join(deployment, "vars", "main.yml")],
        tasks: [
          { import_tasks: path.join(deployment, "tasks", "bootstrap.yml") },
        ],
      },
    ]),
  )
  for (const { root } of Object.values(macs))
    writeFileSync(path.join(root, "state", "calls"), "")
  const inventory = path.join(folder, "inventory.json")
  writeFileSync(
    inventory,
    JSON.stringify({
      all: {
        hosts: Object.fromEntries(
          Object.entries(macs).map(([name, { root, xip }]) => [
            name,
            { mac: root, ...(xip ? { xcode_xip: xip } : {}) },
          ]),
        ),
      },
    }),
  )
  const run = spawnSync(
    "ansible-playbook",
    [
      "--forks",
      "8",
      "--inventory",
      inventory,
      "--extra-vars",
      JSON.stringify({
        ...unrealToolsVars("{{ mac }}"),
        mac_mini_part: "unreal-tools",
        devtools_runtimes: { python3: "{{ mac }}/devtools/python3" },
        admin_username: "andrew",
        metal_download_minutes: minutes,
        ansible_connection: "local",
        ansible_python_interpreter: "{{ mac }}/python3",
        ansible_become_exe: "{{ mac }}/bin/sudo",
        ansible_remote_tmp: "{{ mac }}/tmp",
      }),
      ...(commandLineTools
        ? [
            "--start-at-task",
            "Look for the Xcode command line tools",
            bootstrap,
          ]
        : [part]),
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_FORCE_COLOR: "0",
        ...(notes ? { HOME_OPS_NOTES: notes } : {}),
        // These tasks start no python3, which otherwise puts the Mac's programs first.
        ...(commandLineTools
          ? {
              UNREAL_TOOLS_STAND_IN: `${Object.values(macs)[0].root}/state`,
              PATH: `${Object.values(macs)[0].root}/bin:${process.env.PATH}`,
            }
          : {}),
      },
    },
  )
  return Object.fromEntries(
    Object.entries(macs).map(([name, { root }]) => {
      const recap = new RegExp(
        `^${name} +: ok=\\d+ +changed=(\\d+) +unreachable=(\\d+) +failed=(\\d+)`,
        "m",
      ).exec(run.stdout)
      if (!recap)
        throw new Error(`No result for ${name}: ${run.stdout}${run.stderr}`)
      return [
        name,
        {
          failed: recap[2] !== "0" || recap[3] !== "0",
          changed: Number(recap[1]),
          message: run.stdout
            .split("\n")
            .filter((line) => line.startsWith(`fatal: [${name}]`))
            .join("\n"),
          calls: readFileSync(path.join(root, "state", "calls"), "utf8")
            .split("\n")
            .filter(Boolean),
        },
      ]
    }),
  )
}
