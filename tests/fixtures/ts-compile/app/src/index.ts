import { LEGACY_LIMIT, render } from "widget";
import { widthOf } from "other";
import { QUIET } from "quiet";

// Only `widget` is used here, so a break here is `widget`'s alone.
const drawn: string = render("node");

// Only `other` is used here.
const width: string = widthOf("box");

// Both changed packages are used here, so neither can be singled out.
const shown: string = render(widthOf("box"));

// Wrong before and after the upgrade alike: not the upgrade's doing.
const limit: string = LEGACY_LIMIT;

// `QUIET` changes type between the two versions and nothing here minds.
const quiet: string = String(QUIET);

export const panel = { drawn, width, shown, limit, quiet };
