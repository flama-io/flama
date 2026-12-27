// Type declarations for the typed fixture package.
// Exercises: re-exports, type aliases (including alias chains), interfaces
// (optional + readonly members), functions (optional + rest parameters),
// classes (constructor, inherited members, static members, extends and
// implements), constants and enums (plain + const).

export * from "./helpers.js";

export type UserId = string | number;

/** Alias chain: `UserRef` resolves to `UserId`, which resolves to `string | number`. */
export type UserRef = UserId;

export interface FetchOptions {
  timeout: number;
  retries?: number;
}

export interface User {
  id: number;
  name: string;
  email?: string;
  readonly createdAt: Date;
}

export interface Named {
  name: string;
}

export declare function greet(name: string, greeting?: string): string;

export declare function fetchUser(id: number, opts: FetchOptions): Promise<User>;

export declare function formatValue(value: string, ...rest: number[]): string;

export declare class BaseMath {
  readonly base: number;
  scale(factor: number): number;
}

export declare class Calculator extends BaseMath implements Named {
  name: string;
  constructor(precision?: number);
  count: number;
  readonly version: string;
  private secret: string;
  protected hidden: number;
  add(a: number, b: number): number;
  reset(): void;
  static create(precision?: number): Calculator;
}

export declare const VERSION: string;

export declare let mutableCount: number;

export declare enum Color {
  Red,
  Green,
}

export declare const enum Direction {
  Up,
  Down,
}