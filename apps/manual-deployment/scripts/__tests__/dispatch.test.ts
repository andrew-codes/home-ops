import workspaceConfiguration from "@ha/configuration-workspace"
import { Octokit } from "@octokit/core"
import { execFile } from "node:child_process"
import dispatch from "../dispatch"

// Only the op CLI and GitHub are stood in: the script reads its names through
// the workspace configuration and its providers as it does when run.
jest.mock("node:child_process", () => ({ execFile: jest.fn() }))
jest.mock("@octokit/core", () => ({ Octokit: jest.fn() }))

const mockedExecFile = execFile as unknown as jest.Mock
const MockedOctokit = Octokit as unknown as jest.Mock
const request = jest.fn()

const answerFrom = (items: Record<string, string>) =>
  mockedExecFile.mockImplementation((_file, args: string[], callback) => {
    const reference = args[args.length - 1]
    if (items[reference] === undefined) {
      callback(new Error(`could not read secret '${reference}'`))
    } else {
      callback(null, { stdout: items[reference], stderr: "" })
    }
  })

const opReads = () =>
  mockedExecFile.mock.calls.map(([file, args]) => [file, ...args].join(" "))

const githubToken = process.env["GITHUB_TOKEN"]
let log: jest.SpyInstance

beforeEach(() => {
  process.env["OP_VAULT"] = "test-vault"
  delete process.env["GITHUB_TOKEN"]
  request.mockResolvedValue({ status: 204 })
  MockedOctokit.mockImplementation(() => ({ request }))
  log = jest.spyOn(console, "log").mockReturnValue(undefined)
})

afterEach(() => {
  delete process.env["OP_VAULT"]
  if (githubToken === undefined) {
    delete process.env["GITHUB_TOKEN"]
  } else {
    process.env["GITHUB_TOKEN"] = githubToken
  }
})

describe("starting the Manual Publish workflow", () => {
  it("reads only github/token and dispatches manual-deploy for the named projects", async () => {
    answerFrom({ "op://test-vault/github/token": "token-from-1password" })

    await dispatch(
      workspaceConfiguration,
      {},
      { targetProjects: "pihole, pbs," },
    )

    expect(opReads()).toEqual([
      "op read --no-newline op://test-vault/github/token",
    ])
    expect(MockedOctokit).toHaveBeenCalledWith({ auth: "token-from-1password" })
    expect(request.mock.calls).toEqual([
      [
        "POST /repos/{owner}/{repo}/dispatches",
        {
          owner: "andrew-codes",
          repo: "home-ops",
          event_type: "manual-deploy",
          client_payload: { projects: "pihole,pbs" },
        },
      ],
    ])
    expect(log).toHaveBeenCalledWith(
      "Started the Manual Publish workflow for pihole, pbs.",
    )
  })

  it("uses GITHUB_TOKEN when 1Password cannot read the token", async () => {
    answerFrom({})
    process.env["GITHUB_TOKEN"] = "token-from-environment"

    await dispatch(workspaceConfiguration, {}, { targetProjects: "pihole" })

    expect(MockedOctokit).toHaveBeenCalledWith({
      auth: "token-from-environment",
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("names both providers and dispatches nothing when no token can be read", async () => {
    answerFrom({})

    const failure = dispatch(
      workspaceConfiguration,
      {},
      { targetProjects: "pihole" },
    )

    await expect(failure).rejects.toThrow(
      "could not read secret 'op://test-vault/github/token'",
    )
    await expect(failure).rejects.toThrow(
      "Environment variable GITHUB_TOKEN not set.",
    )
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    ["no flag", {}],
    ["a bare flag", { targetProjects: true }],
    ["an empty list", { targetProjects: " , " }],
  ])(
    "stops before reading any configuration when given %s",
    async (_case, options) => {
      answerFrom({ "op://test-vault/github/token": "token-from-1password" })

      await expect(
        dispatch(workspaceConfiguration, {}, options),
      ).rejects.toThrow("No projects to publish.")
      expect(mockedExecFile).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    },
  )
})
