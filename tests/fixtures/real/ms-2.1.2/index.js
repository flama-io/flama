// Trimmed copy of the real ms entry point. 2.1.3 fixes the ReDoS reported as
// GHSA-96hv-62xj-pgqm and changes no export.
module.exports = function ms(value) {
  return typeof value === "number" ? value : 1;
};
