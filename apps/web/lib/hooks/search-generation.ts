import type {
  ZBookmarkSearchMode,
  ZSortOrder,
} from "@karakeep/shared/types/bookmarks";

/**
 * The search page's URL is the single source of truth for the current search
 * generation: the query text, the keyword/vector mode and the sort order all
 * live in the URL so a refresh (or a second window) reproduces the exact same
 * query, mode and ordering.
 */

export const DEFAULT_SEARCH_MODE: ZBookmarkSearchMode = "fts";
export const DEFAULT_SEARCH_SORT_ORDER: ZSortOrder = "relevance";

export const SEARCH_QUERY_PARAM = "q";
export const SEARCH_MODE_PARAM = "mode";
export const SEARCH_SORT_PARAM = "sort";

/**
 * The committed search state. This is the state the search request is built
 * from; it is only replaced by URL state while the search page is active (see
 * `useBookmarkSearchState` for the intercepting-route freeze).
 */
export interface SearchUrlState {
  query: string;
  mode: ZBookmarkSearchMode;
  sortOrder: ZSortOrder;
}

type SearchParamsLike = Pick<URLSearchParams, "get">;

export function parseSearchMode(value: string | null): ZBookmarkSearchMode {
  if (value === "semantic" || value === "hybrid") {
    return value;
  }
  return DEFAULT_SEARCH_MODE;
}

export function parseSearchSortOrder(value: string | null): ZSortOrder {
  if (value === "asc" || value === "desc" || value === "relevance") {
    return value;
  }
  return DEFAULT_SEARCH_SORT_ORDER;
}

export function parseSearchUrlState(
  searchParams: SearchParamsLike,
): SearchUrlState {
  return {
    query: searchParams.get(SEARCH_QUERY_PARAM) ?? "",
    mode: parseSearchMode(searchParams.get(SEARCH_MODE_PARAM)),
    sortOrder: parseSearchSortOrder(searchParams.get(SEARCH_SORT_PARAM)),
  };
}

/**
 * Builds the canonical search URL for a state. Default values are omitted so
 * plain keyword searches keep the clean `/dashboard/search?q=...` URL and
 * older links without `mode`/`sort` keep meaning keyword + relevance.
 */
export function buildSearchHref(state: Partial<SearchUrlState>): string {
  const query = state.query ?? "";
  const mode = state.mode ?? DEFAULT_SEARCH_MODE;
  const sortOrder = state.sortOrder ?? DEFAULT_SEARCH_SORT_ORDER;

  const params = new URLSearchParams();
  if (query) {
    params.set(SEARCH_QUERY_PARAM, query);
  }
  if (mode !== DEFAULT_SEARCH_MODE) {
    params.set(SEARCH_MODE_PARAM, mode);
  }
  if (sortOrder !== DEFAULT_SEARCH_SORT_ORDER) {
    params.set(SEARCH_SORT_PARAM, sortOrder);
  }
  const queryString = params.toString();
  return `/dashboard/search${queryString ? `?${queryString}` : ""}`;
}

/**
 * Returns the request parameters the backend accepts for a committed state.
 * Vector modes only support relevance ordering (the server rejects other
 * sorts), so the requested sort is forced to relevance unless the keyword
 * (fts) mode is active. The URL's own `sort` value is kept so switching back
 * to keyword mode restores the chosen ordering.
 *
 * A query made up entirely of qualifiers (e.g. `is:fav`) has no text to embed
 * and is served by full-text search even when a vector mode is selected.
 */
export function resolveSearchRequest(
  state: SearchUrlState,
  options: {
    semanticSearchEnabled: boolean;
    hasQueryText: boolean;
  },
): {
  selectedMode: ZBookmarkSearchMode;
  effectiveMode: ZBookmarkSearchMode;
  sortOrder: ZSortOrder;
} {
  const selectedMode = options.semanticSearchEnabled
    ? state.mode
    : DEFAULT_SEARCH_MODE;
  const effectiveMode = options.hasQueryText
    ? selectedMode
    : DEFAULT_SEARCH_MODE;
  const sortOrder: ZSortOrder =
    effectiveMode === DEFAULT_SEARCH_MODE
      ? state.sortOrder
      : DEFAULT_SEARCH_SORT_ORDER;
  return { selectedMode, effectiveMode, sortOrder };
}

function signatureOf(state: SearchUrlState): string {
  return `${state.query}\u0000${state.mode}\u0000${state.sortOrder}`;
}

/**
 * Monotonic query generation.
 *
 * Every distinct committed URL state adopts a new generation. Search requests
 * and their paginated pages are tagged with the generation they were started
 * for; a response belonging to an older generation is stale and must never
 * replace the current generation's results (the race where a slow vector
 * request from a previous query lands after a fast keyword request).
 *
 * The React Query key already isolates generations by their parameters; this
 * coordinator makes the epoch explicit and gives the hook/tests a single
 * place to reason about liveness.
 */
export class SearchGeneration {
  private generation = 0;
  private signature: string | null = null;

  /** Adopts a committed state, bumping the generation only when it changes. */
  adopt(state: SearchUrlState): number {
    const signature = signatureOf(state);
    if (signature !== this.signature) {
      this.signature = signature;
      this.generation += 1;
    }
    return this.generation;
  }

  get current(): number {
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }
}
