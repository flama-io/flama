// The sample app: a CommonJS CLI that strips ANSI colour from log lines.
// strip-ansi 7 dropped the CommonJS build, so `require("strip-ansi")` has
// nothing to load (github.com/chalk/strip-ansi - "This package is now pure ESM").
const stripAnsi = require("strip-ansi");

module.exports = function clean(line) {
  return stripAnsi(line);
};
