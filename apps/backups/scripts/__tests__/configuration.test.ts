import { runPlaybook } from "@ha/ansible"
import workspaceConfiguration from "@ha/configuration-workspace"
import { execFile } from "node:child_process"
import deploy from "../deploy"

// Only the op CLI and Ansible are stood in: the deploy reads its names through
// the workspace configuration and the 1Password provider as it does when run.
jest.mock("node:child_process", () => ({ execFile: jest.fn() }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

const mockedExecFile = execFile as unknown as jest.Mock

// Not real keys: the shape is a private key file's, several lines.
const NAS_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nNASTESTNOTREAL\n-----END OPENSSH PRIVATE KEY-----\n"
const DEPLOY_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nDEPLOYTESTNOTREAL\n-----END OPENSSH PRIVATE KEY-----\n"

// 1Password keeps a key on one line, its line breaks written as \n.
const stored = (key: string) => key.trimEnd().replace(/\n/g, "\\n")

const windows = {
  ip: "10.2.0.70",
  username: "winuser",
  password: "windows password",
  os: "windows",
}
const mac = { ip: "10.2.0.71", username: "macuser", os: "macOS" }

// The vault by reference, with the items and fields the 1Password generator
// creates for the backups names.
const vault = (): Record<string, string> => ({
  "op://test-vault/backup/config": JSON.stringify([windows, mac]),
  "op://test-vault/backup-nas-ssh-key/private": stored(NAS_KEY),
  "op://test-vault/backup-ssh-key/private": stored(DEPLOY_KEY),
})

const answerFrom = (items: Record<string, string>) =>
  mockedExecFile.mockImplementation((_file, args: string[], callback) => {
    const reference = args[args.length - 1]
    if (items[reference] === undefined) {
      callback(new Error(`could not read secret '${reference}'`))
    } else {
      callback(null, { stdout: items[reference], stderr: "" })
    }
  })

beforeEach(() => {
  process.env["OP_VAULT"] = "test-vault"
})

afterEach(() => {
  delete process.env["OP_VAULT"]
})

describe("the backups deploy through the workspace configuration", () => {
  it("reads its three names from 1Password and hands them to the plays", async () => {
    answerFrom(vault())

    await deploy(workspaceConfiguration)

    expect(
      mockedExecFile.mock.calls.map(([file, args]) =>
        [file, ...args].join(" "),
      ),
    ).toEqual([
      "op read --no-newline op://test-vault/backup/config",
      "op read --no-newline op://test-vault/backup-nas-ssh-key/private",
      "op read --no-newline op://test-vault/backup-ssh-key/private",
    ])
    expect(
      (runPlaybook as jest.Mock).mock.calls.map(([, hosts, , , secretVars]) => [
        hosts,
        secretVars,
      ]),
    ).toEqual([
      [
        ["10.2.0.70"],
        { ansible_password: "windows password", nas_ssh_key: NAS_KEY },
      ],
      [
        ["10.2.0.71"],
        { ansible_ssh_private_key: DEPLOY_KEY, nas_ssh_key: NAS_KEY },
      ],
    ])
  })

  it("stops before any play, naming the 1Password reference, when an item is missing", async () => {
    const items = vault()
    delete items["op://test-vault/backup-nas-ssh-key/private"]
    answerFrom(items)

    const failure = deploy(workspaceConfiguration)

    await expect(failure).rejects.toThrow(
      "Configuration value not found, backup/nas/ssh-key/private.",
    )
    await expect(failure).rejects.toThrow(
      "could not read secret 'op://test-vault/backup-nas-ssh-key/private'",
    )
    expect(runPlaybook).not.toHaveBeenCalled()
  })
})
