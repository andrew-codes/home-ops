import { readFileSync } from "fs"
import { join } from "path"

test("reads a file of another project", () => {
  const read = JSON.parse(readFileSync(join(__dirname, "../../../../apps/pve/package.json"), "utf8"))
  expect(read.name).toBe("@ha/pve")
})
