/**
 * The exit codes `flama check` leaves the process with.
 *
 * They live in their own module because three of them are needed by code that
 * writes a report and then hands the code back: the command itself, the report
 * of a run that did not finish, and the guard that catches a run being cut
 * short. `commands/check.ts` re-exports them, which is where they have always
 * been imported from.
 */

/** Nothing breaking was found and every check could answer. */
export const EXIT_MERGE = 0;
/** A breaking change was proven. */
export const EXIT_BREAKING = 1;
/** The comparison could not be carried out, or the run did not finish. */
export const EXIT_INCONCLUSIVE = 2;
/** A breaking change is only suspected: a human has to look. */
export const EXIT_REVIEW = 3;
