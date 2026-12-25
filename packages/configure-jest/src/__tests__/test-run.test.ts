import fs from "fs"
import os from "os"
import path from "path"
import beginTestRun from "../begin-test-run"
import endTestRun from "../end-test-run"

// Node's own modules read the real process.env, not the copy that jest gives a test. Without this,
// the hooks would see the run that this test is part of, and end it.
jest.mock("child_process", () => ({
  spawnSync: (command: string, args: string[], options: object) =>
    jest
      .requireActual("child_process")
      .spawnSync(command, args, { ...options, env: process.env }),
}))

// Jest cannot load Yarn's pnpapi. It answers null for a path that is not virtual, as this package's own is here.
jest.mock("pnpapi", () => ({ resolveVirtual: () => null }), { virtual: true })

describe("a jest test run", () => {
  const outer = { ...process.env }
  let temporary: string

  beforeEach(() => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), "configure-jest-"))
    process.env.TMPDIR = temporary
    delete process.env.HOME_OPS_TEST_RUN
    delete process.env.HOME_OPS_TEST_FOLDER
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...outer }
    fs.rmSync(temporary, { recursive: true, force: true })
  })

  test("gets a temporary folder of its own, which goes when the run ends", () => {
    beginTestRun()

    const folder = process.env.TMPDIR as string
    expect(path.dirname(folder)).toBe(temporary)
    fs.writeFileSync(path.join(folder, "made-by-a-test"), "")

    endTestRun()

    expect(fs.readdirSync(temporary)).toEqual([])
  })

  test("does not start when its folder cannot be made, and says why", () => {
    const stderr = jest.spyOn(process.stderr, "write").mockReturnValue(true)
    fs.rmSync(temporary, { recursive: true })
    process.env.HOME_OPS_TEST_FOLDER = path.join(temporary, "ended-run")

    expect(beginTestRun).toThrow("leftovers.py begin failed")
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("FileNotFoundError"),
    )
  })

  test("does not start without python3", () => {
    process.env.PATH = temporary

    expect(beginTestRun).toThrow("ENOENT")
  })

  test("runs without the cleanup on Windows", () => {
    const { platform } = process
    Object.defineProperty(process, "platform", { value: "win32" })
    try {
      beginTestRun()
      endTestRun()
    } finally {
      Object.defineProperty(process, "platform", { value: platform })
    }

    expect(process.env.TMPDIR).toBe(temporary)
  })
})
