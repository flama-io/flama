// The sample app: CommonJS colour output. chalk 5 is pure ESM (chalk
// docs, "chalk@5 ... ESM-only"), so `require("chalk")` throws after the upgrade.
const chalk = require("chalk");

module.exports = function banner(text) {
  return chalk.bold.red(text);
};
