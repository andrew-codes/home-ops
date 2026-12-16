jest.mock("shelljs", () => ({
  exec: jest.fn(),
}))
import { ConfigurationApi } from "@ha/configuration-api"
import { Configuration } from "@ha/configuration-workspace"
import { when } from "jest-when"
import sh from "shelljs"
import { createClient } from "../docker"

describe("docker", () => {
  const get = jest.fn()
  beforeEach(() => {
    jest.mocked(sh.exec).mockReturnValue({ stderr: "", stdout: "", code: 0 })
    when(sh.exec)
      .calledWith(expect.stringContaining("docker login"), { silent: true })
      .mockReturnValue({ stderr: "", stdout: "", code: 0 })
    when(get).calledWith("github/username").mockReturnValue("username")
  })

  test("Building a docker image proxies to the docker CLI.", async () => {
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await docker.build("some/imageName:latest")

    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/^docker buildx build.*/),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg OWNER=username"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg REPO=home-ops"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--platform linux/amd64"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("-t ghcr.io/username/some/imageName:latest"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/.* -f Dockerfile;$/),
      expect.anything(),
    )
  })

  test("Building a docker image with custom context.", async () => {
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await docker.build("some/imageName:latest", {
      context: "..some/directory",
    })

    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/^docker buildx build.*/),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg OWNER=username"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg REPO=home-ops"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--platform linux/amd64"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("-t ghcr.io/username/some/imageName:latest"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/.* \.\.some\/directory -f Dockerfile;$/),
      expect.anything(),
    )
  })

  test("Building a docker image with custom dockerfile.", async () => {
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await docker.build("some/imageName:latest", {
      dockerFile: "aFile",
    })

    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/^docker buildx build.*/),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg OWNER=username"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--build-arg REPO=home-ops"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("--platform linux/amd64"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringContaining("-t ghcr.io/username/some/imageName:latest"),
      expect.anything(),
    )
    expect(sh.exec).toHaveBeenCalledWith(
      expect.stringMatching(/.* -f aFile;$/),
      expect.anything(),
    )
  })

  // The main build compares this label with main to learn which apps it still
  // has to publish.
  describe("naming the commit an image was built from", () => {
    const env = process.env
    beforeEach(() => {
      process.env = { ...env }
    })
    afterEach(() => {
      process.env = env
    })

    const build = async () => {
      when(sh.exec)
        .calledWith("git rev-parse HEAD", { silent: true })
        .mockReturnValue({
          stderr: "",
          stdout: "23e7fd82b1f3c5d7e9a0b2c4d6e8f0a1b3c5d7e9\n",
          code: 0,
        })
      const docker = await createClient({
        get,
      } as unknown as ConfigurationApi<Configuration>)
      await docker.build("some/imageName:latest")
    }

    test("An image built in CI names the checked out commit.", async () => {
      process.env.CI = "true"

      await build()

      expect(sh.exec).toHaveBeenLastCalledWith(
        expect.stringMatching(
          /^docker buildx build .*--label org\.opencontainers\.image\.revision=23e7fd82b1f3c5d7e9a0b2c4d6e8f0a1b3c5d7e9 /,
        ),
        expect.anything(),
      )
    })

    test("An image built elsewhere names none, because it can hold uncommitted changes.", async () => {
      delete process.env.CI

      await build()

      expect(sh.exec).toHaveBeenLastCalledWith(
        expect.not.stringContaining("image.revision"),
        expect.anything(),
      )
    })
  })

  test("Docker build CLI errors throw error.", async () => {
    when(sh.exec)
      .calledWith(expect.stringContaining("docker build"), expect.anything())
      .mockReturnValue({ stderr: "error", stdout: "", code: 1 })
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await expect(docker.build("some/imageName:latest")).rejects.toThrow("error")
  })

  test("Pushing an image to a registry proxy to the docker CLI.", async () => {
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await docker.pushImage("some/imageName:latest")

    expect(sh.exec).toHaveBeenCalledWith(
      `docker push ghcr.io/username/some/imageName:latest;`,
      expect.anything(),
    )
  })

  test("Docker push CLI errors throw error.", async () => {
    when(sh.exec)
      .calledWith(expect.stringContaining("docker push"), expect.anything())
      .mockReturnValue({ stderr: "error", stdout: "", code: 1 })
    const docker = await createClient({
      get,
    } as unknown as ConfigurationApi<Configuration>)

    await expect(docker.pushImage("some/imageName:latest")).rejects.toThrow(
      "error",
    )
  })
})
