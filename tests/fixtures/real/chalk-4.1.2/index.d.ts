/**
 * Trimmed copy of the real chalk 4.1.2 `index.d.ts`.
 *
 * Two things make this shape hard, and both are kept here: `main` is the
 * *directory* `source`, so the entry point has to be resolved through this
 * manifest, and the module's whole public shape is `export =` a const that is
 * also a namespace (`chalk.Chalk`, `chalk.Level`, …).
 */

declare type Color =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white';

declare namespace chalk {
  type Level = 0 | 1 | 2 | 3;

  interface Options {
    readonly level?: Level;
  }

  interface ChalkFunction {
    (string: string | number): string;
  }

  interface Chalk {
    readonly bold: Chalk & ChalkFunction;
    readonly red: Chalk & ChalkFunction;
    readonly visible: Chalk & ChalkFunction;
  }

  interface ColorSupport {
    level: ColorSupportLevel;
    hasBasic: boolean;
    has256: boolean;
    has16m: boolean;
  }

  interface Instance {
    (template: string, ...values: unknown[]): string;
    stripColor(value: string): string;
  }
}

declare const chalk: chalk.Chalk &
  chalk.ChalkFunction & {
    supportsColor: chalk.ColorSupport | false;
    Level: chalk.Level;
    Color: Color;
    stderr: chalk.Chalk & { supportsColor: chalk.ColorSupport | false };
  };

export = chalk;