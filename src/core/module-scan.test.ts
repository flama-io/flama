import { describe, expect, it } from "vitest";

import { isSameProgram, scanModule } from "./module-scan.js";

const scan = (text: string, name = "a.js"): ReturnType<typeof scanModule> =>
  scanModule(name, text, false);

describe("scanModule — what a file loads", () => {
  it("reads every form that names a module", () => {
    const { references, hazards } = scan(`
      import a from "a"; import "b"; import { c } from "c";
      export { d } from "d"; export * from "e";
      const f = require("f"); const g = import("g"); const h = require(\`h\`);
    `);
    expect(references.map((found) => found.specifier).sort()).toEqual([..."abcdefgh"]);
    expect(hazards).toEqual([]);
  });

  it("asks both loaders for an import a compiler may rewrite", () => {
    expect(scanModule("a.ts", `import a from "a";`, true).references[0]?.modes).toEqual([
      "import",
      "require",
    ]);
  });

  it("skips what exists only for the type checker", () => {
    const { references } = scanModule(
      "a.ts",
      `import type { A } from "a"; export type { B } from "b"; let x: import("c").C; interface D { require: string }`,
      true,
    );
    expect(references).toEqual([]);
  });
});

describe("scanModule — what cannot be followed", () => {
  const HIDDEN: Readonly<Record<string, string>> = {
    "a computed require": `require("a" + b)`,
    "a computed import": `import(name)`,
    "require under another name": `const load = require; load("x")`,
    "require passed on": `run(require)`,
    "require destructured": `const { require: r } = module;`,
    "require.resolve": `require.resolve("x")`,
    "module.require": `module.require("x")`,
    "the main module's require": `process.mainModule.require("x")`,
    createRequire: `import { createRequire } from "node:module";`,
    "createRequire off the namespace": `m.createRequire(u)("x")`,
    eval: `eval("req" + "uire('x')")`,
    "indirect eval": `(0, eval)("x")`,
    "new Function": `new Function("return import('x')")`,
    "Function off a function": `(() => {}).constructor("return import('x')")()`,
    "a computed global": `globalThis["ev" + "al"]("x")`,
    "a named global": `globalThis["eval"]("x")`,
    "an escaped name": `\\u0065val("x")`,
    "process.binding": `process.binding("fs")`,
    "a built-in fetched at runtime": `process.getBuiltinModule("module")`,
    "import.meta.resolve": `import.meta.resolve("x")`,
    "a path into node_modules": `read("node_modules/x/data.txt")`,
    "a template into node_modules": "read(`${cwd}/node_modules/x`)",
    "its own manifest": `read(join(dir, "package.json"))`,
    "a syntax error": `const = 1`,
  };
  for (const [name, text] of Object.entries(HIDDEN)) {
    it(name, () => {
      expect(scan(text).hazards.length).toBeGreaterThan(0);
    });
  }

  it("JSX, whose runtime the compiler imports", () => {
    expect(scanModule("a.jsx", "export default () => <p />", true).hazards).toHaveLength(1);
  });

  it("leaves ordinary code alone", () => {
    const { hazards, anchors } = scan(`
      if (typeof require !== "undefined" && require.main === module) start();
      const root = Function("return this")();
      if (x instanceof Function) Function.prototype.call.call(x);
      new this.constructor("a"); const o = { require: 1, eval: 2 }; o.eval;
      process.env["HOME"]; map[key]; module.exports = {};
    `);
    expect(hazards).toEqual([]);
    expect(anchors).toEqual([]);
  });

  it("reports anchors apart from hazards", () => {
    const found = scan(`read(__dirname, "../../x"); new URL("./d", import.meta.url)`);
    expect(found.hazards).toEqual([]);
    expect(found.anchors.map((anchor) => anchor.what).sort()).toEqual([
      "__dirname",
      "import.meta.url",
    ]);
    expect(found.climbs).toBe(2);
  });

  it("survives code nested deeper than the call stack", () => {
    const deep = `x = ${Array.from({ length: 4000 }, () => "a").join("+")};`;
    expect(scan(deep).hazards).toEqual([]);
    expect(isSameProgram("a.js", deep, `// note\n${deep}`)).toBe(true);
  });
});

describe("isSameProgram", () => {
  const same: readonly (readonly [string, string])[] = [
    ["a(1);", "/* why */ a( 1 ) // done"],
    ["function f(){return 1}", "/** doc */\nfunction f() {\n  return 1;\n}\n"],
    ["for(;a;){}", "for (; a; ) {}"],
  ];
  for (const [before, after] of same) {
    it(`is true for ${JSON.stringify(after)}`, () => {
      expect(isSameProgram("a.js", before, after)).toBe(true);
    });
  }

  const different: readonly (readonly [string, string])[] = [
    ["return_(1)", "return_(2)"],
    ["a = b + c", "a = b - c"],
    ["i++", "i--"],
    ["-a", "+a"],
    ["let a = 1", "const a = 1"],
    ["function f(){return x}", "function f(){return\nx}"],
    ["for(a;;){}", "for(;a;){}"],
    ["if(a);b()", "if(a)b()"],
    ["(a+b)*c", "a+b*c"],
    ["a?.b", "a.b"],
    ["`a ${b}`", "`a  ${b}`"],
    ["/a/g", "/a/i"],
    ["function f(){}", "async function f(){}"],
    ["a = 1", "a = ;"],
  ];
  for (const [before, after] of different) {
    it(`is false for ${JSON.stringify(before)} and ${JSON.stringify(after)}`, () => {
      expect(isSameProgram("a.js", before, after)).toBe(false);
    });
  }
});
