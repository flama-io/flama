import { render } from "widget";

/** What `render` hands back, as this package reads it from the installed widget. */
export type Panel = ReturnType<typeof render>;
