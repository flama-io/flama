import { pad, trim } from "left-pad";

export function order(value: string): string {
  return pad(trim(value), 10);
}
