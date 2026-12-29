/** Calls that cannot be followed: the same in both versions, or an open question. */

import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTree, writeFiles, type Files } from "./app-tree.test-helper.js";
import { comparePython } from "./python-facts.js";

const OLD: Record<string, string> = {
  "lib/__init__.py": `
from .tools import make, check, _box
class Meta(type):
    def __call__(cls, *args): return check(*args)
class Built(metaclass=Meta):
    def __init__(self, a): pass
quick = make(1)
draw = _box.draw
def around(function): return Late(function)
class Late:
    def __init__(self, function): self.function = function
    def __call__(self, *args): return check(*args)
@around
def wrapped(a): pass
def first(a): return second(a)
def second(a): return first(a)
@first
def circle(a): pass
from .fast import sort
`,
  "lib/tools.py": `
def check(a, b=1): return a
def make(size): return lambda *args: check(*args)
class Box:
    def draw(self, a): pass
_box: Box = Box()
`,
  "lib/fast.pyi": "def sort(a: int, key: str = ...) -> int: ...\n",
  "lib/fast.so": "",
};

const APP = `import lib
lib.Built(1)
lib.quick(1)
lib.draw(1)
lib.wrapped(1)
lib.sort(1)
`;

/** The names that stay open when these files of the package change. */
async function open(changed: Files, app = APP, breaks: string[] = []): Promise<string[]> {
  const root = makeTree({ "app.py": app });
  writeFiles(join(root, "old"), OLD);
  writeFiles(join(root, "new"), { ...OLD, ...changed });
  const answer = await comparePython({
    before: [join(root, "old")],
    after: [join(root, "new")],
    sources: [join(root, "app.py")],
  });
  if (!answer.ok) throw new Error(answer.reason);
  expect(answer.facts.breaks.map((one) => one.message)).toEqual(breaks);
  return answer.facts.notKnown.map((one) => one.name).sort();
}

function edit(file: string, from: string, to: string): Files {
  const text = OLD[file] ?? "";
  expect(text).toContain(from);
  return { [file]: text.replace(from, to) };
}

describe("a call that cannot be followed", () => {
  it("is no question when all that decides it is the same", async () => {
    expect(await open({ "lib/other.py": "x = 1\n" })).toEqual([]);
  });

  it("is no question when only the types of a stub changed", async () => {
    expect(await open(edit("lib/fast.pyi", "a: int", "a: int | None"))).toEqual([]);
  });

  it("stays open when a helper changed that gets the arguments", async () => {
    const names = await open(edit("lib/tools.py", "check(a, b=1)", "check(a, b)"));
    expect(names).toEqual(["lib.Built", "lib.quick", "lib.wrapped"]);
  });

  it("is a break when the stub of a compiled function says so", async () => {
    const changed = edit("lib/fast.pyi", "key: str = ...", "key: str");
    expect(await open(changed, APP, ["lib.sort: missing a required argument: 'key'"])).toEqual([]);
  });

  it("stays open when definitions lead back to themselves", async () => {
    expect(await open({}, "import lib\nlib.circle(1)\n")).toEqual(["lib.circle"]);
  });
});
