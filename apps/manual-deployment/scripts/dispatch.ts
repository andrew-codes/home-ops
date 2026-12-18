import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { Octokit } from "@octokit/core"

// The Manual Publish workflow (.github/workflows/manual-deploy.yml) starts on
// this repository's `manual-deploy` dispatch event.
const owner = "andrew-codes"
const repo = "home-ops"
const eventType = "manual-deploy"

type DispatchOptions = {
  // Nx reads `--target-projects` as its own `--target` option and never passes
  // it on, so the root script passes `--targetProjects`. A bare flag arrives as
  // true.
  targetProjects?: string | boolean
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context: unknown,
  options: DispatchOptions = {},
): Promise<void> => {
  const projects =
    typeof options.targetProjects === "string"
      ? options.targetProjects
          .split(",")
          .map((project) => project.trim())
          .filter((project) => project !== "")
      : []
  if (projects.length === 0) {
    throw new Error(
      "No projects to publish. Name them: yarn manual-deploy <project>[,<project>...]",
    )
  }

  const token = await configurationApi.get("github/token")
  const octokit = new Octokit({ auth: token })
  await octokit.request("POST /repos/{owner}/{repo}/dispatches", {
    owner,
    repo,
    event_type: eventType,
    client_payload: {
      projects: projects.join(","),
    },
  })
  console.log(`Started the Manual Publish workflow for ${projects.join(", ")}.`)
}

export default run
