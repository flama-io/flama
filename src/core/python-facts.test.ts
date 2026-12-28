/** The Python helper on small packages that are written for the test. */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { HelperAnswer } from "./helper.js";
import { comparePython, comparePythonApi, type PythonComparison } from "./python-facts.js";

const OLD = {
  "lib/__init__.py": `
from .core import *
from .core import Client, connect, _private
from . import errors
try:
    from .fast import speed
except ImportError:
    from .core import speed

def load(stream, Loader=None): pass
def wait(ms, strict=False): pass
def copy(source, target): pass
def fetch(url): pass
def old(): pass
def kept(): pass
def gone(): pass
`,
  "lib/core.py": `
import functools
__all__ = ["shared", "dropped"]
def shared(): pass
def dropped(): pass
def hidden(): pass
def _private(): pass
def speed(): pass
def same(function):
    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        return function(*args, **kwargs)
    return wrapper
def other(function):
    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        kwargs.pop("b", None)
        return function(*args, **kwargs)
    return wrapper
@same
def plain(a, b=1): pass
@other
def bent(a, b=1): pass
class Base:
    def close(self): pass
    def leave(self): pass
class Client(Base):
    def __init__(self, host, port=80):
        self.host = host
    def __enter__(self):
        return self
    def send(self, data): pass
    def make(self) -> "Client": pass
class Open:
    def __getattr__(self, name): pass
    def known(self): pass
def connect() -> Client: pass
`,
  "lib/errors.py": "class Broken(Exception): pass\n",
  "lib/moved.py": "x = 1\n",
  "lib/magic.py": "def __getattr__(name): pass\ndef real(): pass\n",
};
const NEW = {
  ...OLD,
  "lib/__init__.py": (OLD["lib/__init__.py"] ?? "")
    .replace("Loader=None", "Loader")
    .replace("strict=False", "strict=True")
    .replace("source, target", "target, source")
    .replace("def fetch", "async def fetch")
    .replace(
      "def old(): pass",
      'def old():\n    import warnings\n    warnings.warn("", DeprecationWarning)',
    )
    .replace("def gone(): pass", ""),
  "lib/core.py": (OLD["lib/core.py"] ?? "")
    .replace('"shared", "dropped"', '"shared"')
    .replace("def dropped(): pass", "")
    .replace("def plain(a, b=1)", "def plain(a)")
    .replace("def bent(a, b=1)", "def bent(a)")
    .replace("def leave(self): pass", "")
    .replace("host, port=80", "host, *, port=80")
    .replace("    def known(self): pass", ""),
  "lib/moved.py": undefined,
  "lib/magic.py": "def __getattr__(name): pass\n",
};

const dir = mkdtempSync(join(tmpdir(), "flama-python-test-"));
const versions = { before: [join(dir, "old")], after: [join(dir, "new")] };

function write(name: string, code: string): string {
  const file = join(dir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, code);
  return file;
}

function facts<T>(answer: HelperAnswer<T>): T {
  if (!answer.ok) throw new Error(answer.reason);
  return answer.facts;
}

let files = 0;
async function compare(code: string): Promise<PythonComparison> {
  files += 1;
  const sources = [write(`app${String(files)}.py`, code)];
  return facts(await comparePython({ ...versions, sources }));
}
const breaks = (result: PythonComparison) =>
  result.breaks.map((one) => `${String(one.line)} ${one.kind} ${one.name}`);

beforeAll(() => {
  for (const [side, content] of Object.entries({ old: OLD, new: NEW })) {
    for (const [name, code] of Object.entries(content)) {
      if (code !== undefined) write(join(side, name), code);
    }
  }
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the Python helper", () => {
  it("finds names that are gone, through re-exports, modules and strings", async () => {
    const result = await compare(`import lib
from lib import gone, kept, dropped as d
import lib.moved
import lib.core as core
lib.gone()
core.dropped()
lib.kept()
names = ["lib.gone", "lib.kept", "not.this"]
`);
    expect(breaks(result)).toEqual([
      "2 gone lib.gone",
      "2 gone lib.dropped",
      "3 gone lib.moved",
      "5 gone lib.gone",
      "6 gone lib.core.dropped",
      "8 gone lib.gone",
    ]);
    // A text that looks like a name may be something else.
    expect(result.breaks.map((one) => one.sure)).toEqual([true, true, true, true, true, false]);
    expect(result.uses.find((one) => one.name === "lib.kept")?.count).toBe(2);
    expect(result.notKnown).toEqual([]);
  });

  it("follows objects to their methods", async () => {
    const result = await compare(`import lib
from lib import Client
client = Client("a")
client.close()
client.leave()
lib.connect().make().leave()
with Client("a") as other:
    other.leave()
def use(given: Client, unknown):
    given.leave()
    unknown.leave()
class Mine(Client):
    def __init__(self):
        self.inner = Client("a")
    def run(self):
        self.leave()
        self.inner.leave()
        self.own()
    def own(self): pass
`);
    expect(result.breaks.map((one) => one.line)).toEqual([5, 6, 8, 10, 16, 17]);
    expect(result.breaks.every((one) => one.sure && one.kind === "gone")).toBe(true);
  });

  it("finds calls that no longer fit", async () => {
    const result = await compare(`import lib
from lib import core
lib.load("a")
lib.load("a", "b")
lib.load(stream="a", Loader="b")
lib.Client("a", 80)
lib.Client("a", port=80)
lib.fetch("a")
core.plain(1, b=2)
core.bent(1, b=2)
`);
    expect(breaks(result)).toEqual([
      "3 call lib.load",
      "6 call lib.Client",
      "8 async lib.fetch",
      "9 call lib.core.plain",
      "10 call lib.core.bent",
    ]);
    expect(result.breaks[0]?.message).toContain("'Loader'");
    // The decorator of `bent` changes the arguments, so the source does not prove it.
    expect(result.breaks.map((one) => one.sure)).toEqual([true, true, true, true, false]);
  });

  it("finds calls that fit and may do something else", async () => {
    const result = await compare(`import lib
lib.wait(5)
lib.wait(5, strict=False)
lib.copy("a", "b")
lib.copy(source="a", target="b")
lib.old()
`);
    expect(result.breaks).toEqual([]);
    expect(result.changed.map((one) => [one.line, one.kind, one.before, one.after])).toEqual([
      [2, "default", "strict=False", "strict=True"],
      [4, "position", "source", "target"],
      [4, "position", "target", "source"],
    ]);
    expect(result.obsolete.map((one) => one.line)).toEqual([6]);
  });

  it("knows when the project expects the failure", async () => {
    const result = await compare(`import lib
try:
    from lib import gone
except ImportError:
    gone = None
try:
    from lib import dropped
except ModuleNotFoundError:
    pass
try:
    import elsewhere
except ImportError:
    from lib import gone as g
if lib.__version__ < "2":
    lib.gone()
if hasattr(lib, "gone"):
    lib.gone()
`);
    expect(result.breaks.map((one) => [one.line, one.sure, one.expected])).toEqual([
      [3, true, true],
      // Python raises ImportError for a missing name, which this does not catch.
      [7, true, false],
      // Only reached when the other package is not there.
      [13, false, false],
      [15, true, true],
      [17, true, true],
    ]);
  });

  it("does not guess", async () => {
    const result = await compare(`import lib
from lib import magic
from lib import *
from lib.core import Open
magic.real()
Open().known()
lib.load(*args)
def f(lib):
    lib.gone()
lib = other()
`);
    expect(result.breaks).toEqual([]);
    const reasons = result.notKnown.map((one) => [one.line, one.about, one.name]);
    expect(reasons).toContainEqual([3, "name", "lib"]);
    expect(reasons).toContainEqual([5, "name", "lib.magic.real"]);
    expect(reasons).toContainEqual([6, "name", "lib.core.Open().known"]);
  });

  it("names the files it could not read", async () => {
    const sources = [write("bad.py", "print 'x'\n"), write("good.py", "import lib\n")];
    const result = facts(await comparePython({ ...versions, sources }));
    expect(result).toMatchObject({ files: 1, notRead: [sources[0]] });
  });

  it("runs nothing of the project or the package, and leaves nothing behind", async () => {
    const marker = join(dir, "it-ran");
    const code = `open(${JSON.stringify(marker)}, "w").close()\ndef a(): pass\n`;
    const packageFile = write("run/lib/__init__.py", code);
    const versionsToRun = { before: [join(dir, "run")], after: [join(dir, "run")] };
    const sources = [write("run-app.py", `${code}import lib\nlib.a()\n`)];
    const result = facts(await comparePython({ ...versionsToRun, sources }));
    facts(await comparePythonApi(versionsToRun));
    expect(result.uses.map((one) => one.name)).toContain("lib.a");
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dirname(packageFile))).toEqual(["__init__.py"]);
  });

  it("gives a reason when a version has no Python module", async () => {
    mkdirSync(join(dir, "empty"));
    const answer = await comparePythonApi({ ...versions, after: [join(dir, "empty")] });
    expect(answer).toEqual({
      ok: false,
      reason: "one of the two versions has no Python module to compare",
    });
  });

  it("compares the API of two versions", async () => {
    const result = facts(await comparePythonApi(versions));
    const changes = result.changes.map((one) => `${one.kind} ${one.name}`);
    expect(changes).toEqual(
      expect.arrayContaining([
        "removed lib.gone",
        "removed lib.moved",
        "removed lib.core.dropped",
        "removed lib.core.Open.known",
        "changed lib.load",
        "changed lib.core.Client.__init__",
      ]),
    );
    expect(changes.join()).not.toMatch(/kept|_private|shared/);
    const same = facts(await comparePythonApi({ before: versions.before, after: versions.before }));
    expect(same.changes).toEqual([]);
  });
});
