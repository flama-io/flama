// The sample app: cleans up what a user typed. 4.17.21 replaced the regular
// expression behind `_.trim` (CVE-2020-28500), and it changes no export.
const lodash = require("lodash");

module.exports = function name(typed) {
  return lodash.trim(typed);
};
