import { Command } from "commander";

export const program = new Command()
  .name("demo")
  .option("--port <number>", "port to use", "8080")
  .action(() => undefined);
