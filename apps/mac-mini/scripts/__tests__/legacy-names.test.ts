import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// Intent: the captain's ask to carry the Mac mini's settings over the rename from mac-runner (HOO-981):
// the deploy moves the devtools stamp and removes the Brewfile folder under their old names, and removes
// the old sudoers and SSH files only once the new ones exist, so the Mac never loses its passwordless sudo
// or its SSH settings. The tasks run against paths under a temporary folder; expected values are typed here.
const deployment = path.join(__dirname, "..", "..", "src", "deployment")
const play = path.join(__dirname, "fixtures", "legacy-names-play.yml")
const hasAnsible =
  spawnSync("ansible-playbook", ["--version"], { stdio: "ignore" }).status === 0

const paths = {
  legacy_sudoers_file: "etc/sudoers.d/90-mac-runner-admin",
  sudoers_file: "etc/sudoers.d/90-mac-mini-admin",
  legacy_sshd_dropin: "etc/ssh/050-mac-runner.conf",
  sshd_dropin: "etc/ssh/050-mac-mini.conf",
  legacy_devtools_stamp: "home/.local/state/mac-runner/devtools-applied",
  devtools_stamp: "home/.local/state/mac-mini/devtools-applied",
  legacy_brewfile_dir: "home/.config/mac-runner",
} as const

type Name = keyof typeof paths

/** Runs the migration once over the files `setup` wrote; `use` reads what is left. */
const migrate = (
  setup: Record<Name, string | undefined>,
  use: (exists: (name: Name) => boolean, read: (name: Name) => string) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "legacy-names-test-"))
  try {
    const copy = path.join(root, "deployment")
    mkdirSync(copy)
    cpSync(path.join(deployment, "tasks"), path.join(copy, "tasks"), {
      recursive: true,
    })
    cpSync(path.join(deployment, "vars"), path.join(copy, "vars"), {
      recursive: true,
    })
    cpSync(play, path.join(copy, "play.yml"))
    const extra: Record<string, string> = {}
    for (const name of Object.keys(paths) as Name[]) {
      extra[name] = path.join(root, paths[name])
      const text = setup[name]
      if (text !== undefined) {
        mkdirSync(path.dirname(extra[name]), { recursive: true })
        writeFileSync(extra[name], text)
      }
    }
    mkdirSync(path.join(root, "home/.config/mac-runner"), { recursive: true })
    const result = spawnSync(
      "ansible-playbook",
      [
        "--connection",
        "local",
        "--inventory",
        "localhost,",
        "--extra-vars",
        JSON.stringify(extra),
        path.join(copy, "play.yml"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ANSIBLE_NOCOLOR: "1",
          ANSIBLE_LOCAL_TEMP: path.join(root, "lt"),
          ANSIBLE_REMOTE_TEMP: path.join(root, "rt"),
        },
      },
    )
    expect(`${result.stdout}${result.stderr}`).toMatch(/failed=0/)
    expect(result.status).toBe(0)
    use(
      (name) => existsSync(path.join(root, paths[name])),
      (name) => readFileSync(path.join(root, paths[name]), "utf8"),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

jest.setTimeout(120_000)
const suite = hasAnsible ? describe : describe.skip
suite("tasks/legacy-names.yml", () => {
  it("moves the stamp, removes the old folder, and removes the old files once the new ones exist", () => {
    migrate(
      {
        legacy_sudoers_file: "old sudoers\n",
        sudoers_file: "new sudoers\n",
        legacy_sshd_dropin: "old sshd\n",
        sshd_dropin: "new sshd\n",
        legacy_devtools_stamp: "main abc123 personal\n",
        devtools_stamp: undefined,
        legacy_brewfile_dir: undefined,
      },
      (exists, read) => {
        expect(exists("legacy_sudoers_file")).toBe(false)
        expect(read("sudoers_file")).toBe("new sudoers\n")
        expect(exists("legacy_sshd_dropin")).toBe(false)
        expect(read("sshd_dropin")).toBe("new sshd\n")
        expect(read("devtools_stamp")).toBe("main abc123 personal\n")
        expect(exists("legacy_devtools_stamp")).toBe(false)
        expect(exists("legacy_brewfile_dir")).toBe(false)
      },
    )
  })

  it("keeps the old sudoers file while the new one does not exist", () => {
    migrate(
      {
        legacy_sudoers_file: "old sudoers\n",
        sudoers_file: undefined,
        legacy_sshd_dropin: undefined,
        sshd_dropin: undefined,
        legacy_devtools_stamp: undefined,
        devtools_stamp: undefined,
        legacy_brewfile_dir: undefined,
      },
      (exists, read) => {
        expect(read("legacy_sudoers_file")).toBe("old sudoers\n")
        expect(exists("sudoers_file")).toBe(false)
      },
    )
  })
})
