import { expect, it, vi } from "vitest";

import { SharedWork } from "./shared-work.js";

it("does the work once, also for a caller that asks while it is running", async () => {
  const shared = new SharedWork();
  const work = vi.fn(async () => Promise.resolve({ answer: 1 }));
  const [first, second] = await Promise.all([shared.once("a", work), shared.once("a", work)]);
  expect(await shared.once("a", work)).toBe(first);
  expect(second).toBe(first);
  expect(work).toHaveBeenCalledTimes(1);
  await shared.once("b", work);
  expect(work).toHaveBeenCalledTimes(2);
});

it("gives every caller the same failure", async () => {
  const shared = new SharedWork();
  const work = vi.fn(async () => Promise.reject(new Error("no")));
  await expect(shared.once("a", work)).rejects.toThrow("no");
  await expect(shared.once("a", work)).rejects.toThrow("no");
  expect(work).toHaveBeenCalledTimes(1);
});

it("cleans up at the end, and at once for work that finishes later", () => {
  const shared = new SharedWork();
  const cleanup = vi.fn();
  shared.whenDone(cleanup);
  expect(cleanup).not.toHaveBeenCalled();
  shared.dispose();
  expect(cleanup).toHaveBeenCalledTimes(1);
  const late = vi.fn();
  shared.whenDone(late);
  expect(late).toHaveBeenCalledTimes(1);
});
