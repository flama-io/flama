// The sample app: merges user settings. 4.17.21 is the security fix for
// CVE-2020-8203 / GHSA-p6mc-m468-83gg (prototype pollution through
// `_.mergeWith`), and it changes no export.
const lodash = require("lodash");

module.exports = function settings(defaults, incoming) {
  return lodash.mergeWith({}, defaults, incoming, undefined);
};
