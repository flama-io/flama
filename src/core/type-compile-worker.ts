/** The process `type-compile-side.ts` starts: reads a job file, writes the answer. */

import { readFileSync, writeFileSync } from "node:fs";

import { readSide, type BaseJob, type TargetJob } from "./type-compile-side.js";

const [input, output] = process.argv.slice(2);
if (input === undefined || output === undefined) {
  throw new Error("usage: type-compile-worker <job file> <answer file>");
}
const job = JSON.parse(readFileSync(input, "utf8")) as TargetJob | BaseJob;
writeFileSync(output, JSON.stringify(readSide(job)));
