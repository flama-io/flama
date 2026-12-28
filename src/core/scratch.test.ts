import { createServer } from "node:http";

import { describe, expect, it } from "vitest";

describe("scratch", () => {
  for (const delay of [1, 2]) {
    it(`inline 64KiB every ${String(delay)}ms`, async () => {
      const server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(timer);
            return;
          }
          res.write(chunk);
        }, delay);
        timer.unref();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const response = await fetch(`http://127.0.0.1:${String(port)}/x`);
      let chunks = 0;
      let bytes = 0;
      const started = Date.now();
      for await (const chunk of response.body!) {
        chunks += 1;
        bytes += chunk.byteLength;
        if (Date.now() - started > 800) break;
      }
      console.log(`got ${String(chunks)} chunks ${String(bytes)} bytes`);
      server.close();
      expect(true).toBe(true);
    }, 20_000);
  }
});
