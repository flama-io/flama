// Trimmed copy of the real minimist entry point. 1.2.6 is the security fix for
// CVE-2021-44906 (prototype pollution through the parsed options object); the
// public API is unchanged, which is all this fixture asserts.
module.exports = function minimist(args) {
  return { _: Array.isArray(args) ? args : [] };
};
