export function pad(value, width) {
  return value.padStart(width);
}

export function trim(value) {
  return value.trim();
}

/** Added in 1.1.0. Nothing existing calls it. */
export function unpad(value) {
  return value.trimStart();
}
