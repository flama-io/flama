// Runtime stub for the typed fixture. The extractor reads the declarations
// next to this file (dist/index.d.ts); this stub only exists so that the
// package layout resembles a real published package.
export function greet(name, greeting) {
  return `${greeting ?? "Hello"}, ${name}!`;
}