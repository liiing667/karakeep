import { describe, expect, it } from "vitest";

import {
  buildSearchHref,
  DEFAULT_SEARCH_MODE,
  DEFAULT_SEARCH_SORT_ORDER,
  parseSearchMode,
  parseSearchSortOrder,
  parseSearchUrlState,
  resolveSearchRequest,
  SearchGeneration,
  type SearchUrlState,
} from "./search-generation";

function params(entries: Record<string, string>): URLSearchParams {
  return new URLSearchParams(entries);
}

describe("parseSearchUrlState", () => {
  it("reads q/mode/sort from the URL with safe defaults", () => {
    expect(parseSearchUrlState(params({}))).toEqual({
      query: "",
      mode: "fts",
      sortOrder: "relevance",
    });
    expect(
      parseSearchUrlState(
        params({ q: "quokka", mode: "semantic", sort: "desc" }),
      ),
    ).toEqual({ query: "quokka", mode: "semantic", sortOrder: "desc" });
  });

  it("falls back to keyword + relevance for unknown or stale params", () => {
    expect(parseSearchMode("vector")).toBe(DEFAULT_SEARCH_MODE);
    expect(parseSearchMode(null)).toBe(DEFAULT_SEARCH_MODE);
    expect(parseSearchSortOrder("newest")).toBe(DEFAULT_SEARCH_SORT_ORDER);
    expect(parseSearchSortOrder(null)).toBe(DEFAULT_SEARCH_SORT_ORDER);
    expect(
      parseSearchUrlState(params({ mode: "bogus", sort: "bogus" })),
    ).toEqual({ query: "", mode: "fts", sortOrder: "relevance" });
  });
});

describe("buildSearchHref", () => {
  it("omits default mode and sort so old/clean URLs keep working", () => {
    expect(
      buildSearchHref({ query: "quokka", mode: "fts", sortOrder: "relevance" }),
    ).toBe("/dashboard/search?q=quokka");
    expect(buildSearchHref({})).toBe("/dashboard/search");
  });

  it("encodes non-default mode and sort and round-trips through the parser", () => {
    const href = buildSearchHref({
      query: "Quokka sightings",
      mode: "hybrid",
      sortOrder: "asc",
    });
    expect(href).toBe(
      "/dashboard/search?q=Quokka+sightings&mode=hybrid&sort=asc",
    );
    const parsed = parseSearchUrlState(
      new URL(href, "http://localhost").searchParams,
    );
    expect(parsed).toEqual({
      query: "Quokka sightings",
      mode: "hybrid",
      sortOrder: "asc",
    });
  });

  it("preserves the full state when patching one field", () => {
    const current = parseSearchUrlState(
      params({ q: "quokka", mode: "semantic", sort: "desc" }),
    );
    expect(buildSearchHref({ ...current, sortOrder: "relevance" })).toBe(
      "/dashboard/search?q=quokka&mode=semantic",
    );
    expect(buildSearchHref({ ...current, mode: "fts" })).toBe(
      "/dashboard/search?q=quokka&sort=desc",
    );
  });
});

describe("resolveSearchRequest", () => {
  const state: SearchUrlState = {
    query: "quokka",
    mode: "semantic",
    sortOrder: "desc",
  };

  it("forces relevance for vector modes (the server rejects other sorts)", () => {
    expect(
      resolveSearchRequest(state, {
        semanticSearchEnabled: true,
        hasQueryText: true,
      }),
    ).toEqual({
      selectedMode: "semantic",
      effectiveMode: "semantic",
      sortOrder: "relevance",
    });
  });

  it("honours the URL sort for keyword search", () => {
    expect(
      resolveSearchRequest(
        { ...state, mode: "fts" },
        {
          semanticSearchEnabled: true,
          hasQueryText: true,
        },
      ),
    ).toEqual({
      selectedMode: "fts",
      effectiveMode: "fts",
      sortOrder: "desc",
    });
  });

  it("degrades qualifier-only queries to full-text search", () => {
    const qualifierOnly: SearchUrlState = {
      query: "is:fav",
      mode: "hybrid",
      sortOrder: "asc",
    };
    expect(
      resolveSearchRequest(qualifierOnly, {
        semanticSearchEnabled: true,
        hasQueryText: false,
      }),
    ).toEqual({
      selectedMode: "hybrid",
      effectiveMode: "fts",
      sortOrder: "asc",
    });
  });

  it("hides vector modes when semantic search is disabled", () => {
    expect(
      resolveSearchRequest(state, {
        semanticSearchEnabled: false,
        hasQueryText: true,
      }),
    ).toEqual({
      selectedMode: "fts",
      effectiveMode: "fts",
      sortOrder: "desc",
    });
  });
});

describe("SearchGeneration", () => {
  it("assigns a new monotonic generation only when the committed state changes", () => {
    const generation = new SearchGeneration();
    const first: SearchUrlState = {
      query: "cat",
      mode: "semantic",
      sortOrder: "relevance",
    };
    expect(generation.adopt(first)).toBe(1);
    // Re-adopting the same URL state (e.g. a re-render or modal freeze) is
    // the same generation.
    expect(generation.adopt({ ...first })).toBe(1);
    expect(generation.current).toBe(1);

    const keyword: SearchUrlState = {
      query: "cat",
      mode: "fts",
      sortOrder: "relevance",
    };
    const keywordGeneration = generation.adopt(keyword);
    expect(keywordGeneration).toBe(2);
    expect(generation.isCurrent(keywordGeneration)).toBe(true);
    expect(generation.isCurrent(1)).toBe(false);

    const nextQuery: SearchUrlState = {
      query: "dog",
      mode: "fts",
      sortOrder: "relevance",
    };
    expect(generation.adopt(nextQuery)).toBe(3);
  });

  it("discards late responses from a superseded generation (the vector/keyword race)", () => {
    const generation = new SearchGeneration();
    const vectorQuery: SearchUrlState = {
      query: "cat",
      mode: "semantic",
      sortOrder: "relevance",
    };
    const vectorGeneration = generation.adopt(vectorQuery);

    // The slow vector request is still in flight when the user switches to
    // keyword search.
    const keywordQuery: SearchUrlState = {
      query: "cat",
      mode: "fts",
      sortOrder: "relevance",
    };
    const keywordGeneration = generation.adopt(keywordQuery);

    // Fast keyword results land first and belong to the current generation.
    expect(generation.isCurrent(keywordGeneration)).toBe(true);

    // The old vector response arrives late: its generation is stale and must
    // not be applied over the keyword results.
    expect(generation.isCurrent(vectorGeneration)).toBe(false);
  });

  it("binds paginated requests to the generation that started them", () => {
    const generation = new SearchGeneration();
    const firstPageGeneration = generation.adopt({
      query: "quokka",
      mode: "fts",
      sortOrder: "desc",
    });
    // Page 2 is requested while the same generation is current.
    expect(generation.isCurrent(firstPageGeneration)).toBe(true);

    // Changing the query starts a new generation; a page-2 callback from the
    // old list can no longer append to the new list.
    const newGeneration = generation.adopt({
      query: "pelican",
      mode: "fts",
      sortOrder: "desc",
    });
    expect(newGeneration).toBe(2);
    expect(generation.isCurrent(firstPageGeneration)).toBe(false);
  });
});
