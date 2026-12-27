/**
 * The TypeScript app's build.
 *
 * It reads `tsconfig.json` for the output directory and the directories to
 * compile, writes the same layout under `lib/`, and writes a source map next to
 * every emitted file — so the app's test run and the reports that follow it meet
 * build output rather than source, which is the point of having the app at all.
 *
 * The compiler is Node itself: `module.stripTypeScriptTypes` removes the type
 * annotations and leaves every other character where it was. That is what makes
 * the source maps below honest without pretending to be something else — the
 * emitted line and column of a construct is the line and column of the same
 * construct in the source, so the map says exactly that, one mapping per line,
 * in the shape a compiler writes one.
 *
 * Node is the whole toolchain here on purpose. A build that needs a compiler
 * downloaded first would make this app answer differently from the JavaScript
 * one for a reason that has nothing to do with the language.
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const config = JSON.parse(await readFile(join(appRoot, "tsconfig.json"), "utf8"));
const outDir = resolve(appRoot, config.compilerOptions?.outDir ?? "lib");
const sourceDirectories = config.include ?? ["src", "test"];

/** A path as a URL inside a map or a comment: always forward slashes. */
function toUrlPath(path) {
  return path.split("\\").join("/");
}

/**
 * One mapping per line, from generated line *n* to source line *n*.
 *
 * `AACA` is the four deltas an emitter writes for a mapping: generated column 0,
 * source file 0, source line +1, source column 0. Every later line steps down one
 * more source line, so every group is `AACA` again. Writing `AAAA` after the
 * first group holds every generated line at the first source line, which maps a
 * line the compiler emitted further down onto a line nobody wrote it on.
 */
function identityMappings(lineCount) {
  return Array.from({ length: lineCount }, () => "AACA").join(";");
}

/** Every `.ts` file under `directory`, in a stable order. */
async function* typeScriptFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* typeScriptFiles(path);
    else if (entry.name.endsWith(".ts")) yield path;
  }
}

await rm(outDir, { recursive: true, force: true });

let emitted = 0;
for (const directory of sourceDirectories) {
  for await (const source of typeScriptFiles(join(appRoot, directory))) {
    const name = relative(appRoot, source);
    const target = join(outDir, name.replace(/\.ts$/, ".js"));
    const code = stripTypeScriptTypes(await readFile(source, "utf8"), { mode: "strip" });
    if (typeof code !== "string") {
      throw new Error(`${name} could not be stripped; this build has no way to compile it`);
    }
    // The line count the map has to cover: the generated file's own lines.
    const trimmed = code.trimEnd();
    const lines = trimmed === "" ? 0 : trimmed.split("\n").length;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      `${code}//# sourceMappingURL=${toUrlPath(relative(dirname(target), `${target}.map`))}\n`,
    );
    await writeFile(
      `${target}.map`,
      JSON.stringify({
        version: 3,
        file: relative(outDir, target).split("\\").join("/"),
        sourceRoot: "",
        sources: [toUrlPath(relative(dirname(target), source))],
        names: [],
        mappings: identityMappings(lines),
      }),
    );
    emitted += 1;
  }
}

console.log(`built ${String(emitted)} file(s) into ${relative(appRoot, outDir)}`);
