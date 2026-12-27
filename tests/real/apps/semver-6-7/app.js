// The sample app: CommonJS, using the range checks whose signatures semver 7
// kept. Only the entry point moved (`./semver.js` -> `./index.js`).
const { satisfies, valid } = require("semver");

module.exports = function supported(range, version) {
  return satisfies(valid(version), range);
};
