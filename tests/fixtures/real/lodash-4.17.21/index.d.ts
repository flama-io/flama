declare const lodash: {
  mergeWith: (object: object | null | undefined, source: object | null | undefined, customizer?: unknown) => object;
  defaultsDeep: (object: object | null | undefined) => object;
  zipObject: (keys: readonly string[] | null | undefined, values?: readonly unknown[] | null) => object;
  trim: (string?: string) => string;
};
export = lodash;
