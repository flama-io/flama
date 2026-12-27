// Trimmed copy of the real semver 7.6.3 `index.js`: the entry point moved from
// `./semver.js` (6.x) to `./index.js`, which re-exports the same CommonJS API.
const range = require('./range.js');
const semver = require('./semver.js');

module.exports = {
  ...range,
  ...semver,
};
