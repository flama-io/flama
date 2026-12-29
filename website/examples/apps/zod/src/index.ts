import { z } from "zod";

export const Settings = z.record(z.string());
export const issues = (value: unknown): string[] => {
  const read = Settings.safeParse(value);
  return read.success ? [] : read.error.errors.map((one) => one.message);
};
