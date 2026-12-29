import { addDays, formatISO } from "date-fns";

export const due = (from: Date): string => formatISO(addDays(from, 14), { representation: "date" });
