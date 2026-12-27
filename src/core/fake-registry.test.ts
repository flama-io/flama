import { describe, expect, it, vi } from "vitest";

import { makeTarball } from "./fake-registry.js";

describe("makeTarball", () => {
  it("gives every call its own archive, even at the same instant", async () => {
    // Two suites run as parallel processes and publish a version each, so the
    // helper is called concurrently from more than one place. Two calls that
    // start in the same millisecond must still build two distinct archives.
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const [a, b] = await Promise.all([
        makeTarball({ "package.json": JSON.stringify({ version: "1.0.0" }) }),
        makeTarball({ "package.json": JSON.stringify({ version: "2.0.0" }) }),
      ]);
      expect(Buffer.from(a).length).toBeGreaterThan(0);
      expect(Buffer.from(b).length).toBeGreaterThan(0);
      expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).not.toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
