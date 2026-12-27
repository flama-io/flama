import { pad, trim } from "left-pad";

export function order(value) {
  return pad(trim(value), 10);
}
