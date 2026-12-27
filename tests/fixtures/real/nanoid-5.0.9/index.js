// Trimmed copy of the real nanoid 5.0.9 `index.js`: version 5 dropped the
// `require` condition and the CommonJS build, and `urlAlphabet` is gone, so a
// CommonJS app has nothing to load and one name no longer exists.
export function nanoid(size = 21) {
  return "x".repeat(size);
}
export function customAlphabet(alphabet, size = 21) {
  return () => nanoid(size);
}
