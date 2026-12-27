/**
 * Trimmed copy of the real p-limit 3.1.0 `index.d.ts`: `export =` a function
 * that is merged with a namespace, where the namespace member is itself an
 * overloaded call signature.
 */

declare namespace pLimit {
  interface Limit {
    readonly activeCount: number;
    readonly pendingCount: number;
    clearQueue: () => void;
    <Arguments extends unknown[], ReturnType>(
      fn: (...arguments: Arguments) => PromiseLike<ReturnType> | ReturnType,
      ...arguments: Arguments
    ): Promise<ReturnType>;
  }
}

declare function pLimit(concurrency: number): pLimit.Limit;

export = pLimit;