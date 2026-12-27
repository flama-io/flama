// The sample app: parses its own argv. 1.2.6 is the security fix for
// CVE-2021-44906 (prototype pollution in the parsed object); the API is the same.
const minimist = require("minimist");

module.exports = function parse(argv) {
  return minimist(argv)._;
};
