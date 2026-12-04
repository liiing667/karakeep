import { describe, expect, test } from "vitest";

import { htmlToTextContent } from "./htmlText";

describe("htmlToTextContent", () => {
  test("concatenates text nodes without adding whitespace between tags", () => {
    expect(htmlToTextContent("<p>First</p><p>Second</p>")).toBe("FirstSecond");
  });

  test("decodes entities like textContent does", () => {
    expect(
      htmlToTextContent("<p>A &amp; B &#39;quoted&#39; &nbsp; C</p>"),
    ).toBe("A & B 'quoted' \u00a0 C");
  });

  test("ignores comments and tags but keeps their text", () => {
    expect(htmlToTextContent("<!-- hidden --><p>Shown</p>")).toBe("Shown");
  });
});
