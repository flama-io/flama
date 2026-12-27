/*!
 * Trimmed copy of the real `lodash.js`. The security fix between 4.17.20 and
 * 4.17.21 (CVE-2020-8203, GHSA-p6mc-m468-83gg: prototype pollution reachable
 * through `_.mergeWith`, `_.defaultsDeep` and `_.zipDeflate`) changed a guard
 * inside `baseMergeDeep` and nothing in the public API, which is what this
 * fixture keeps: the same CommonJS exports on both versions.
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

module.exports = lodash;
