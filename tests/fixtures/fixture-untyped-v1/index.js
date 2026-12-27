// Installed (0.1.0) side of the "package with no types" fixture pair.
// There are no `.d.ts` files and no JSDoc annotations, so the extractor can
// only fall back to what TypeScript infers from the JavaScript itself.
// Verification must not crash, and must not invent breaking changes.

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function label(prefix, value) {
  return `${prefix}:${value}`;
}

export class Queue {
  constructor() {
    this.items = [];
  }

  push(item) {
    this.items.push(item);
  }

  take() {
    return this.items.shift();
  }
}
