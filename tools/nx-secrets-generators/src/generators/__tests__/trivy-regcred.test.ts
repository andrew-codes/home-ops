import { createTreeWithEmptyWorkspace } from "@nx/devkit/testing"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { secretsSealGenerator } from "../secrets-seal"

let mockReadAll = false

jest.mock("@ha/configuration-1password", () => ({
  sealedOnePasswordConfiguration: {
    getNames: () => [
      "regcred/server",
      "regcred/username",
      "regcred/password",
      "velero/key-id",
    ],
    get: async (name: string) => {
      const fields: Record<string, string> = {
        "regcred/server": "ghcr.io",
        "regcred/username": "registry-user",
        "regcred/password": "stand-in-token",
      }
      if (name === "velero/key-id" && mockReadAll) return "stand-in-key"
      if (!(name in fields)) throw new Error(`Unexpected secret read: ${name}`)
      return fields[name]
    },
  },
}))

test("HOO-705: seal only the registry credential for Trivy without changing default secrets", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "trivy-seal-"))
  const oldPath = process.env.PATH
  const tree = createTreeWithEmptyWorkspace()
  tree.write(
    "infrastructure/production/trivy-operator/kustomization.yaml",
    "resources:\n  - ../../base/trivy-operator\n",
  )
  tree.write(
    "infrastructure/production/secrets/kustomization.yaml",
    "resources:\n  - regcred-sealed.yaml\n",
  )
  tree.write(
    "infrastructure/production/secrets/regcred-sealed.yaml",
    "existing sealed secret\n",
  )
  try {
    writeFileSync(path.join(bin, "kubeseal"), "#!/bin/sh\ncat\n")
    chmodSync(path.join(bin, "kubeseal"), 0o755)
    process.env.PATH = `${bin}:${oldPath}`
    await secretsSealGenerator(tree, {
      env: "production",
      target: "trivy-regcred",
    })
    const output = JSON.parse(
      tree.read(
        "infrastructure/production/trivy-operator/regcred-sealed.yaml",
        "utf-8",
      ) ?? "",
    )
    expect(output.metadata).toMatchObject({
      name: "regcred",
      namespace: "trivy-system",
    })
    expect(output.type).toBe("kubernetes.io/dockerconfigjson")
    const config = JSON.parse(
      Buffer.from(output.data[".dockerconfigjson"], "base64").toString(),
    )
    expect(config.auths["ghcr.io"]).toMatchObject({
      username: "registry-user",
      password: "stand-in-token",
    })
    expect(
      tree.read(
        "infrastructure/production/trivy-operator/kustomization.yaml",
        "utf-8",
      ),
    ).toContain("  - regcred-sealed.yaml")
    expect(
      tree.read(
        "infrastructure/production/secrets/regcred-sealed.yaml",
        "utf-8",
      ),
    ).toBe("existing sealed secret\n")
    expect(
      tree.read(
        "infrastructure/production/secrets/kustomization.yaml",
        "utf-8",
      ),
    ).toBe("resources:\n  - regcred-sealed.yaml\n")
  } finally {
    process.env.PATH = oldPath
    rmSync(bin, { recursive: true, force: true })
  }
})

test("HOO-705: a full production seal writes registry credentials for both namespaces", async () => {
  const bin = mkdtempSync(path.join(tmpdir(), "trivy-seal-"))
  const oldPath = process.env.PATH
  const tree = createTreeWithEmptyWorkspace()
  tree.write(
    "infrastructure/production/trivy-operator/kustomization.yaml",
    "resources:\n  - ../../base/trivy-operator\n",
  )
  tree.write(
    "infrastructure/production/velero/kustomization.yaml",
    "resources:\n  - ../../base/velero\n",
  )
  try {
    writeFileSync(path.join(bin, "kubeseal"), "#!/bin/sh\ncat\n")
    chmodSync(path.join(bin, "kubeseal"), 0o755)
    process.env.PATH = `${bin}:${oldPath}`
    mockReadAll = true
    await secretsSealGenerator(tree, { env: "production" })
    for (const [directory, namespace] of [
      ["secrets", "default"],
      ["trivy-operator", "trivy-system"],
    ]) {
      const result = JSON.parse(
        tree.read(
          `infrastructure/production/${directory}/regcred-sealed.yaml`,
          "utf-8",
        ) ?? "",
      )
      expect(result.metadata).toMatchObject({ name: "regcred", namespace })
      const docker = JSON.parse(
        Buffer.from(result.data[".dockerconfigjson"], "base64").toString(),
      )
      expect(docker.auths["ghcr.io"]).toMatchObject({
        username: "registry-user",
        password: "stand-in-token",
      })
    }
  } finally {
    mockReadAll = false
    process.env.PATH = oldPath
    rmSync(bin, { recursive: true, force: true })
  }
})
