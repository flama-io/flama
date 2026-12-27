// Installed (3.0.0) side of the complex-generics fixture pair: generic
// functions, conditional-looking type aliases, generic interfaces, classes and
// constrained type parameters.

export declare function map<T, U>(items: T[], transform: (item: T) => U): U[];

export declare function firstOr<T>(items: T[], fallback: T): T;

export declare function groupBy<T, K extends string | number>(
  items: T[],
  keyOf: (item: T) => K,
): Record<K, T[]>;

export interface Pair<A, B> {
  first: A;
  second: B;
}

export type Maybe<T> = T | null;

export type Handler<TEvent> = (event: TEvent) => void | Promise<void>;

export declare class Collection<T> {
  items: T[];
  add(item: T): void;
  size(): number;
}

export declare function pick<K extends keyof Pair<unknown, unknown>>(
  pair: Pair<unknown, unknown>,
  key: K,
): unknown;
