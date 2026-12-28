import type { Panel } from "@mono/alpha";
import { render } from "widget";

// `render` used to take the name of a node, and `Panel` is what it hands back.
// After the upgrade it takes the node itself, so this call stops type-checking:
// the break is here, in the package that links `@mono/alpha`.
export const drawn: Panel = render("node");
