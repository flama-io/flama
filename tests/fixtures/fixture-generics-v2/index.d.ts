// Candidate (3.1.0) side of the complex-generics fixture pair. All existing
// generic signatures are unchanged, so the upgrade must stay safe; only
// additions (`zipWith`, `Dictionary`, `Collection.first()`, `UNSET`) are new.

export declare function map<T, U>(items: T[], transform: (item: T) => U): U[];

export declare function firstOr<T>(items: T[], fallback: T): T;

export declare function groupBy<T, K extends string | number>(
  items: T[],
  keyOf: (item: T) => K,
): Record<K, T[]>;

export declare function zipWith<T, U, V>(left: T[], right: U[], combine: (a: T, b: U) => V): V[];

export interface Pair<A, B> {
  first: A;
  second: B;
}

export interface Dictionary<K, V> {
  entries: Pair<K, V>[];
}

export type Maybe<T> = T | null;

export type Handler<TEvent> = (event: TEvent) => void | Promise<void>;

export declare class Collection<T> {
  items: T[];
  add(item: T): void;
  first(): T | undefined;
  size(): number;
}

export declare function pick<K extends keyof Pair<unknown, unknown>>(
  pair: Pair<unknown, unknown>,
  key: K,
): unknown;

export declare const UNSET: unique symbol;
