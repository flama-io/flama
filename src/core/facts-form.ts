/** Checks the form of what a helper answers. Its output is data, and has no type until it was looked at. */

export type Check = (value: unknown) => boolean;
export const text: Check = (value) => typeof value === "string";
export const count: Check = (value) => typeof value === "number";
export const flag: Check = (value) => typeof value === "boolean";
export const oneOf =
  (...allowed: string[]): Check =>
  (value) =>
    allowed.some((one) => one === value);
export const list =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(item);
export const record =
  (fields: Readonly<Record<string, Check>>): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.entries(fields).every(([name, check]) =>
      check((value as Record<string, unknown>)[name]),
    );
