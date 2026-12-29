/*!
 * Trimmed copy of the real `lodash.js`. 4.17.21 replaced the regular expression
 * behind `_.trim`, which could take very long (CVE-2020-28500), and changed
 * nothing in the public API.
 */
var lodash = function (value) {
  return value;
};

lodash.mergeWith = function mergeWith(object, source, customizer) {
  return Object.assign(object ?? {}, source ?? {});
};
lodash.defaultsDeep = function defaultsDeep(object) {
  return Object.assign({}, object);
};
lodash.zipObject = function zipObject(keys, values) {
  return {};
};
lodash.trim = function trim(string) {
  return String(string).replace(/^\s+|\s+$/g, "");
};

module.exports = lodash;
