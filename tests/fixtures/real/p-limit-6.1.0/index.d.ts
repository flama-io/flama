/**
 * Trimmed copy of the real p-limit 6.1.0 `index.d.ts`: the same API as version
 * 3, now an ES module with an `exports` map whose `types` condition is a
 * separate entry, a named type alias and a default-exported function.
 */

export type LimitFunction = {
  readonly activeCount: number;
  readonly pendingCount: number;
  concurrency: number;
  clearQueue: () => void;
  <Arguments extends unknown[], ReturnType>(
    function_: (...arguments_: Arguments) => PromiseLike<ReturnType> | ReturnType,
    ...arguments_: Arguments
  ): Promise<ReturnType>;
};

export default function pLimit(concurrency: number): LimitFunction;