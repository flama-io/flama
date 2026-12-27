// Candidate (0.2.0) side of the "package with no types" fixture pair.
// `label` was reimplemented, `Queue` gained a method and `describe` is new.
// None of that is observable through the (untyped) surface, so the upgrade
// must be reported as safe rather than as an error.

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function label(prefix, value) {
  return `${prefix} -> ${value}`;
}

export function describe(items) {
  return `${items.length} items`;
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

  clear() {
    this.items = [];
  }
}
