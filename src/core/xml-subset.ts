/**
 * A small reader for the XML of project files: elements, attributes and text.
 *
 * Document types and their entities are refused, so a file cannot make it load
 * something or grow without end.
 */

export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

interface Building {
  name: string;
  attributes: Record<string, string>;
  children: Building[];
  text: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};
const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/uy;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
const DEEPEST = 100;

function plain(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/giu, (whole, hex, decimal, name) => {
    if (typeof name === "string") return ENTITIES[name] ?? whole;
    const code = typeof hex === "string" ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The root element, or undefined when the text is not XML of this simple kind. */
export function parseXml(source: string): XmlElement | undefined {
  const text = source.replace(/^\uFEFF/u, "");
  const open: Building[] = [];
  let root: Building | undefined;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (match === null) return undefined;
    const [, raw, closing, name, attributes = "", empty, words] = match;
    const parent = open.at(-1);
    if (closing !== undefined) {
      if (open.pop()?.name !== closing) return undefined;
    } else if (name !== undefined) {
      const element: Building = { name, attributes: {}, children: [], text: "" };
      for (const [, key = "", double, single] of attributes.matchAll(ATTRIBUTE)) {
        element.attributes[key] = plain(double ?? single ?? "");
      }
      if (parent !== undefined) parent.children.push(element);
      else if (root === undefined) root = element;
      else return undefined;
      if (empty === "") open.push(element);
      if (open.length > DEEPEST) return undefined;
    } else if (raw !== undefined || words !== undefined) {
      if (parent !== undefined) parent.text += raw ?? plain(words ?? "");
      else if ((raw ?? words ?? "").trim() !== "") return undefined;
    }
  }
  return open.length === 0 ? root : undefined;
}
