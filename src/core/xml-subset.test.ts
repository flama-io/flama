import { describe, expect, it } from "vitest";

import { parseXml } from "./xml-subset.js";

describe("the XML of project files", () => {
  it("reads elements, attributes and text", () => {
    const root = parseXml(
      `\uFEFF<?xml version="1.0"?>\n<!-- a <b> -->\n<Project Sdk='A' x="1 &lt; 2">\n  <A Condition="'$(X)' == ''">one &amp; &#116;wo</A><B/>\n  <C><![CDATA[<raw>]]></C>\n</Project>\n`,
    );
    expect(root?.name).toBe("Project");
    expect(root?.attributes).toEqual({ Sdk: "A", x: "1 < 2" });
    expect(root?.children.map((one) => [one.name, one.text])).toEqual([
      ["A", "one & two"],
      ["B", ""],
      ["C", "<raw>"],
    ]);
    expect(root?.children[0]?.attributes).toEqual({ Condition: "'$(X)' == ''" });
  });

  it.each([
    ["an element that is not closed", "<a><b></a>"],
    ["two roots", "<a/><b/>"],
    ["text outside", "<a/>text"],
    ["a document type", '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>'],
    ["an attribute without quotes", "<a b=c/>"],
    ["too many levels", "<a>".repeat(200) + "</a>".repeat(200)],
    ["nothing", ""],
  ])("refuses %s", (_, text) => {
    expect(parseXml(text)).toBeUndefined();
  });
});
