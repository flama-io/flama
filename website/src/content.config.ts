import { glob } from "astro/loaders";
import { defineCollection } from "astro:content";

/** The repository's own `docs/`, so there is one copy of every page. */
export const collections = {
  docs: defineCollection({ loader: glob({ pattern: "*.md", base: "../docs" }) }),
};
