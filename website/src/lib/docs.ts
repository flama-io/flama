export const REPOSITORY = "https://github.com/flama-io/flama";

export interface DocsGroup {
  readonly title: string;
  readonly pages: readonly { readonly id: string; readonly label: string }[];
}

/** The sidebar, in reading order. A page missing here fails the build. */
export const DOCS: readonly DocsGroup[] = [
  {
    title: "Using Flama",
    pages: [
      { id: "checks", label: "The checks" },
      { id: "typescript", label: "TypeScript apps" },
      { id: "output", label: "Reading the output" },
      { id: "github-action", label: "GitHub Action" },
      { id: "auto-merge", label: "Auto-merge" },
      { id: "faq", label: "FAQ" },
    ],
  },
  {
    title: "Reference",
    pages: [
      { id: "cli", label: "Commands" },
      { id: "exit-codes", label: "Exit codes" },
      { id: "configuration", label: "Configuration" },
      { id: "security-model", label: "Security model" },
    ],
  },
  {
    title: "Contributing",
    pages: [
      { id: "architecture", label: "Architecture" },
      { id: "adding-an-ecosystem", label: "Adding an ecosystem" },
      { id: "releasing", label: "Releasing" },
    ],
  },
];

/**
 * Turns links written for GitHub into links that work on the site: a sibling
 * page becomes `/docs/<page>`, anything else in the repository opens on GitHub.
 * Tables get a wrapper so that a wide one scrolls instead of the page.
 */
export function siteLinks(html: string): string {
  return html
    .replace(/href="([a-z-]+)\.md(#[^"]*)?"/g, 'href="/docs/$1$2"')
    .replace(/href="\.\.\/([^"]+)"/g, `href="${REPOSITORY}/blob/main/$1"`)
    .replaceAll("<table>", '<div class="table"><table>')
    .replaceAll("</table>", "</table></div>");
}
