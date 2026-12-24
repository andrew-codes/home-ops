const { isMap, isScalar, isSeq, parseDocument } = require("yaml")

// A folded or block scalar can extend beyond its first source line.
const isOneLineFileName = (source) => (item) =>
  isScalar(item) &&
  !!item.range &&
  typeof item.value === "string" &&
  item.value.trim() !== "" &&
  !item.value.includes("\n") &&
  !source.slice(item.range[0], item.range[1]).includes("\n")

// Restrict entries to block-list lines so an insertion preserves the surrounding YAML.
const withKustomizationResource = (kustomizationPath, current, resource) => {
  if (current === undefined) {
    throw new Error(
      `${kustomizationPath} does not exist, so ${resource} cannot be added to it.`,
    )
  }
  const document = parseDocument(current)
  if (document.errors.length > 0) {
    throw new Error(`${kustomizationPath} is not valid YAML.`)
  }
  const resources = isMap(document.contents)
    ? document.contents.get("resources", true)
    : undefined
  if (resources === undefined) {
    throw new Error(`${kustomizationPath} has no resources list.`)
  }
  if (
    !isSeq(resources) ||
    !resources.range ||
    resources.flow ||
    resources.items.length === 0
  ) {
    throw new Error(
      `${kustomizationPath} has a resources key that is not a list with one entry per line.`,
    )
  }
  const items = resources.items
  if (!items.every(isOneLineFileName(current))) {
    throw new Error(
      `${kustomizationPath} has a resources entry that is not a file name on one line.`,
    )
  }
  if (items.some((item) => item.value === resource)) {
    return undefined
  }
  const listStart = resources.range[0]
  const lastEnd = items[items.length - 1].range[1]
  const indent = listStart - (current.lastIndexOf("\n", listStart) + 1)
  const lineEnd = current.indexOf("\n", lastEnd)
  const entry = `${" ".repeat(indent)}- ${resource}\n`
  return lineEnd === -1
    ? `${current}\n${entry}`
    : `${current.slice(0, lineEnd + 1)}${entry}${current.slice(lineEnd + 1)}`
}

module.exports = { withKustomizationResource }
