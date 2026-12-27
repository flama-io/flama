/**
 * A patch release that keeps every export and every signature and changes what
 * `pad` does: it now pads on the right. Nothing that reads the API can see it,
 * which is the point — the app's own test is the only thing that can.
 */
export function pad(value, width) {
  return value.padEnd(width);
}

export function trim(value) {
  return value.trim();
}
