/** Ambient T3 / Effect v4 globals. Used only for local typechecking; T3 injects them at runtime. */

declare const Schema: {
  String: unknown;
  Number: unknown;
  Boolean: unknown;
  Struct: (fields: Record<string, unknown>) => unknown;
  Array: (item: unknown) => unknown;
  Literals: (values: readonly string[]) => unknown;
  optional: (schema: unknown) => unknown;
  Record: (key: unknown, value: unknown) => unknown;
};

declare const Effect: {
  fn: (body: (...args: never[]) => unknown) => unknown;
  gen: (body: () => Generator<unknown, unknown, unknown>) => unknown;
  sync: (fn: () => unknown) => unknown;
  all: (effects: unknown[], options?: { concurrency?: number }) => unknown;
};

declare const Option: {
  isNone: (value: unknown) => boolean;
  isSome: (value: unknown) => boolean;
};

declare const T3: Record<string, unknown>;
