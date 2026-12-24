const configure = require("@ha/configure-jest")

// tests/ holds `node --test` files; Jest matches no .mts file.
module.exports = configure({ collectCoverageFrom: ["**/scripts/**"] })
