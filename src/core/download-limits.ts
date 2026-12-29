/**
 * The limits every registry download runs under.
 *
 * A registry is remote input, and reading it is not free: a response that never
 * ends keeps a process alive forever, and one that keeps sending fills memory
 * until the process dies. Both are ways a pull request — or anything between it
 * and us — can stall a check without ever answering it, and a check that did
 * not finish has verified nothing.
 *
 * So every download here is bounded twice over:
 *
 * - **size**: the body is read in chunks and stopped at
 *   {@link DEFAULT_MAX_DOWNLOAD_BYTES} rather than buffered whole, which also
 *   covers a registry that lies about `content-length`. The cap is per body: a
 *   check reads several (two versions, plus the trust packument), so its peak
 *   memory is a multiple of the cap, not the cap itself;
 * - **time**: one *package download* — that package's metadata and the archive
 *   that follows it — has an overall budget of
 *   {@link DEFAULT_DOWNLOAD_DEADLINE_MS}, and every request made inside it is
 *   aborted when that budget runs out. The budget is per download: a check that
 *   reads several packages, or the install-scripts check reading a packument of its own,
 *   spends one budget per download rather than one for the whole check.
 *
 * Hitting either limit raises a {@link DownloadLimitError}. Neither one is a
 * pass and neither one is retryable: the caller reports `unknown`.
 */

import { DownloadLimitError, type DownloadPart } from "./resolver-errors.js";

/**
 * The largest single download Flama will read, in bytes: one packument or one
 * tarball.
 *
 * 256 MiB rather than 64 MiB because the largest real registry responses are
 * already past the smaller number: the registry's record of `@prisma/client`
 * alone is 68,714,943 bytes, and archives such as
 * `@cloudflare/workerd-linux-64` reach 51 MB. These records grow with every
 * release, so a cap that refuses today's biggest packages is a bug, not a bound.
 * 256 MiB still leaves an endless response far short of exhausting a machine.
 */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;

/**
 * How long one package download may take in total, in milliseconds.
 *
 * The per-request timeout bounds a single attempt; this bounds the whole
 * download, which is a packument followed by an archive and so outlives any one
 * request. A download that is still going when the budget runs out is abandoned.
 * The budget is per download: a second package, or a packument the install-scripts check
 * reads for itself, is a new download with a new budget.
 */
export const DEFAULT_DOWNLOAD_DEADLINE_MS = 30_000;

/** The overall time budget for one download. */
export interface DownloadDeadline {
  /** Aborted, with the {@link DownloadDeadline.reason}, when the budget runs out. */
  readonly signal: AbortSignal;
  /** The error the download ends with when the budget runs out. */
  readonly reason: DownloadLimitError;
  /** `true` once the budget has run out. */
  expired(): boolean;
  /** Stops the timer. Call it when the download is over, however it ended. */
  cancel(): void;
}

/**
 * Starts an overall time budget for one download.
 *
 * The timer is not ref'd: a deadline must never be the reason a finished
 * process stays alive.
 */
export function createDownloadDeadline(
  limitMs: number = DEFAULT_DOWNLOAD_DEADLINE_MS,
): DownloadDeadline {
  const controller = new AbortController();
  const reason = new DownloadLimitError({ kind: "deadline", limitMs });
  const timer = setTimeout(() => controller.abort(reason), limitMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    reason,
    expired(): boolean {
      return controller.signal.aborted;
    },
    cancel(): void {
      clearTimeout(timer);
    },
  };
}

/**
 * The size limit for a body, carrying which half of the download it was spent on.
 *
 * `part` is left out rather than set to `undefined`: the limit is a discriminated
 * union that callers print, and the two must not read differently over whether a
 * caller happened to know.
 */
function sizeLimit(maxBytes: number, part: DownloadPart | undefined): DownloadLimitError {
  return new DownloadLimitError(
    part === undefined
      ? { kind: "size", limitBytes: maxBytes }
      : { kind: "size", limitBytes: maxBytes, part },
  );
}

/**
 * Reads a response body, refusing to read past `maxBytes`.
 *
 * The body is consumed chunk by chunk and the count is kept by what arrived,
 * not by what the registry claimed: a `content-length` header is checked first
 * only because refusing early is cheaper, and a lying header changes nothing.
 * A body that outlives `deadline` is abandoned as soon as the abort lands.
 *
 * @throws {DownloadLimitError} When the body is too large or too slow.
 */
export async function readBoundedBody(
  response: Response,
  limits: { maxBytes: number; deadline?: DownloadDeadline; part?: DownloadPart },
): Promise<Uint8Array> {
  const { maxBytes, deadline, part } = limits;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw sizeLimit(maxBytes, part);
  }
  if (response.body === null) {
    return readWholeBody(response, maxBytes, deadline, part);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  // A read that is waiting on a slow body does not notice a deadline on its
  // own, so the abort has to cut the stream underneath it: cancelling the
  // reader settles the pending `read()` as done, and the loop then sees the
  // expired deadline and throws the deadline's reason. Without this, a slow
  // registry that keeps trickling bytes would be read forever, the very thing
  // the deadline exists to stop.
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (deadline !== undefined) {
    if (deadline.expired()) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      throw deadline.reason;
    }
    deadline.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw sizeLimit(maxBytes, part);
      }
      chunks.push(value);
    }
  } catch (error: unknown) {
    // Let the registry stop sending, then say which limit was hit.
    await reader.cancel().catch(() => undefined);
    if (deadline?.expired() === true) {
      throw deadline.reason;
    }
    throw error;
  } finally {
    if (deadline !== undefined) {
      deadline.signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
  }

  if (deadline?.expired() === true) {
    throw deadline.reason;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Reads a body that arrived without a stream, still bounded.
 *
 * Only reachable when the response carries no body to stream over — a fetch
 * answer from the network always does — so neither the byte cap nor the
 * deadline is applied while this waits for the whole buffer. The expired-deadline
 * check below is what keeps it from reporting a body a finished budget had
 * already given up on.
 */
async function readWholeBody(
  response: Response,
  maxBytes: number,
  deadline: DownloadDeadline | undefined,
  part: DownloadPart | undefined,
): Promise<Uint8Array> {
  if (deadline?.expired() === true) {
    throw deadline.reason;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw sizeLimit(maxBytes, part);
  }
  if (deadline?.expired() === true) {
    throw deadline.reason;
  }
  return new Uint8Array(buffer);
}
