// Trimmed copy of the real nanoid 3.3.8 `index.cjs` (the `require` condition).
exports.nanoid = function nanoid(size = 21) {
  return "x".repeat(size);
};
exports.customAlphabet = function customAlphabet(alphabet, size = 21) {
  return () => nanoid(size);
};
exports.urlAlphabet = function urlAlphabet() {
  return "use";
};
