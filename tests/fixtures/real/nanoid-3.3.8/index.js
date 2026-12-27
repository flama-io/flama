// Trimmed copy of the real nanoid 3.3.8 `index.js` (the `import` condition).
export function nanoid(size = 21) {
  return "x".repeat(size);
}
export function customAlphabet(alphabet, size = 21) {
  return () => nanoid(size);
}
export function urlAlphabet() {
  return "use";
}
