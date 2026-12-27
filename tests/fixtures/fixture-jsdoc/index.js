// Plain JavaScript fixture: all types come from JSDoc comments.
// Exercises: JSDoc @param/@returns (including optional `[x]` syntax),
// exported @typedef types, async functions, constants, and class members
// typed via JSDoc.

/**
 * A two-dimensional point.
 *
 * @typedef {object} Point
 * @property {number} x
 * @property {number} [y]
 * @export
 */

/**
 * Repeats a message.
 *
 * @param {string} message
 * @param {number} [times=1]
 * @returns {string}
 */
export function repeat(message, times = 1) {
  return message.repeat(times);
}

/**
 * Computes the length of a vector.
 *
 * @param {Point} p
 * @returns {number}
 */
export function length(p) {
  return Math.sqrt(p.x * p.x + (p.y ?? 0) ** 2);
}

/**
 * Loads a key asynchronously.
 *
 * @param {string} key
 * @returns {Promise<string>}
 */
export async function loadKey(key) {
  return key;
}

/** @type {number} */
export const LIMIT = 10;

export let counter = 0;

export class Counter {
  /**
   * @param {string} label
   */
  constructor(label) {
    this.label = label;
    this.count = 0;
  }

  /**
   * @returns {number}
   */
  increment() {
    this.count += 1;
    return this.count;
  }
}
