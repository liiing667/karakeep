const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  copy: "©",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  nbsp: "\u00a0",
  ndash: "–",
  quot: '"',
  rdquo: "”",
  reg: "®",
  rsquo: "’",
  trade: "™",
};

function decodeEntities(text: string) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => {
      return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    });
}

/**
 * Returns an HTML fragment's text the way `Node.textContent` does: all text
 * nodes in document order, entities decoded, with no implied separators
 * between tags. Highlight offsets are measured against that text, so
 * re-anchoring a highlight against a freshly crawled body needs the same view.
 */
export function htmlToTextContent(htmlContent: string): string {
  if (!htmlContent) {
    return "";
  }

  return decodeEntities(
    htmlContent
      // Comments aren't part of textContent.
      .replace(/<!--[\s\S]*?-->/g, "")
      // A tag is markup; everything between them is text. Quoted attribute
      // values may themselves contain `>`.
      .replace(/<[^>"']*(?:"[^"]*"|'[^']*')*[^>]*>/g, ""),
  );
}
