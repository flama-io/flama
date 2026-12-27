// The sample app: turns a duration string into milliseconds. 2.1.3 fixes the
// ReDoS reported as GHSA-96hv-62xj-pgqm and changes no export.
const ms = require("ms");

module.exports = function timeout(value) {
  return ms(value);
};
