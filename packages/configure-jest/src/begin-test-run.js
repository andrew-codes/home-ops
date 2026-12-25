const { leftovers } = require("./leftovers")

// Jest's workers start after this and inherit the environment it sets.
module.exports = () => {
  for (const line of leftovers("begin").split("\n").filter(Boolean)) {
    const at = line.indexOf("=")
    process.env[line.slice(0, at)] = line.slice(at + 1)
  }
}
