// Trimmed copy of the real ms entry point. The code of 2.1.2 and 2.1.3 differs
// in one space, so both versions of this fixture are the same.
module.exports = function ms(value) {
  return typeof value === "number" ? value : 1;
};
