/**
 * Work whose answer is the same for every package in a pull request.
 *
 * Building the project and running its tests says something about the pull
 * request, not about one of its packages. Repeating it per package made a run
 * over thirty packages take thirty times as long and say the same thing.
 *
 * One of these belongs to one run, so nothing is remembered between two pull
 * requests. What is kept is the promise: a package that asks while the work is
 * still going waits for it instead of starting it again.
 */
export class SharedWork {
  private readonly started = new Map<string, Promise<unknown>>();
  private readonly cleanups: (() => void)[] = [];
  private over = false;

  /** The answer for `key`, doing the work the first time it is asked for. */
  once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.started.get(key);
    if (existing !== undefined) return existing as Promise<T>;
    const promise = work();
    // Whoever awaits it handles a failure. This stops Node from ending the
    // process over one that nobody is waiting for any more.
    promise.catch(() => undefined);
    this.started.set(key, promise);
    return promise;
  }

  /**
   * Runs `cleanup` when the whole run is over. Work that outlived its time limit
   * can finish after that, and is then cleaned up at once.
   */
  whenDone(cleanup: () => void): void {
    if (this.over) cleanup();
    else this.cleanups.push(cleanup);
  }

  /** Removes everything the shared work left for later packages to read. */
  dispose(): void {
    this.over = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.started.clear();
  }
}
