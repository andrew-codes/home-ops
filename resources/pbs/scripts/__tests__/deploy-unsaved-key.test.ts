// Intent: before andrew-mbp/public-key is saved, the direct pbs:deploy command stops at that read, before
// the play (review of 265d850c2, proof-scenario-gaps). The real 1Password adapter reads; only op is stood in.
import { runPlaybook } from "@ha/ansible"
import createOnePasswordConfigurationApi from "@ha/configuration-1password"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import { execFile } from "node:child_process"
import { env } from "node:process"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  execFile: jest.fn(),
}))

const NOT_SAVED = "op://home-ops/andrew-mbp/public-key"

it("stops before the play when andrew-mbp/public-key is not saved yet", async () => {
  const read: string[] = []
  ;(execFile as unknown as jest.Mock).mockImplementation(
    (_file, [, , reference], done) => {
      read.push(reference)
      // op's own words for a field that is not there.
      if (reference === NOT_SAVED) {
        done(new Error(`[ERROR] could not read secret '${reference}'`))
      } else {
        const stdout = reference.endsWith("/ssh-host-key")
          ? standInHostKey("pbs")
          : "saved"
        done(null, { stdout, stderr: "" })
      }
    },
  )
  const before = env["OP_VAULT"]
  env["OP_VAULT"] = "home-ops"
  try {
    await expect(
      deploy(createOnePasswordConfigurationApi([]) as any),
    ).rejects.toThrow(NOT_SAVED)
  } finally {
    if (before === undefined) delete env["OP_VAULT"]
    else env["OP_VAULT"] = before
  }

  expect(read.at(-1)).toBe(NOT_SAVED)
  expect(runPlaybook).not.toHaveBeenCalled()
})
