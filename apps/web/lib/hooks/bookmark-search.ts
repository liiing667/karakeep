import { useCallback, useEffect, useMemo, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useClientConfig } from "@/lib/clientConfig";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";

import type {
  ZBookmarkSearchMode,
  ZSortOrder,
} from "@karakeep/shared/types/bookmarks";
import { useTRPC } from "@karakeep/shared-react/trpc";
import { parseSearchQuery } from "@karakeep/shared/searchQueryParser";

import { useInSearchPageStore } from "../store/useInSearchPageStore";
import {
  buildSearchHref,
  parseSearchUrlState,
  resolveSearchRequest,
  SearchGeneration,
  type SearchUrlState,
} from "./search-generation";

const SEARCH_DEBOUNCE_MS = 10;

/**
 * The committed search state for the current query generation.
 *
 * The URL (`q`, `mode`, `sort`) is the source of truth. While the search page
 * is active the URL state is adopted directly. When an intercepting route
 * (e.g. the bookmark preview modal) changes the path away from
 * `/dashboard/search`, the last search state is frozen so the background search
 * page and the header search box keep their query instead of resetting.
 */
export function useBookmarkSearchState() {
  const { semanticSearchEnabled } = useClientConfig().search;
  const searchParams = useSearchParams();
  const pathname = usePathname();

  const urlState = useMemo(
    () => parseSearchUrlState(searchParams),
    [searchParams],
  );
  const committedStateRef = useRef<SearchUrlState>(urlState);
  if (pathname.startsWith("/dashboard/search")) {
    committedStateRef.current = urlState;
  }
  const searchState = committedStateRef.current;

  // One epoch per distinct committed URL state. The same coordinator instance
  // is reused across renders of this hook; callers (the query hook) tag their
  // requests with the generation.
  const generationRef = useRef<SearchGeneration | null>(null);
  if (generationRef.current === null) {
    generationRef.current = new SearchGeneration();
  }
  const generation = generationRef.current.adopt(searchState);

  const parsed = useMemo(
    () => parseSearchQuery(searchState.query),
    [searchState.query],
  );
  const hasQueryText = parsed.text.trim().length > 0;

  const { selectedMode, effectiveMode, sortOrder } = resolveSearchRequest(
    searchState,
    { semanticSearchEnabled, hasQueryText },
  );

  return {
    searchQuery: searchState.query,
    /** Mode shown by the selector (feature-gated), including vector modes. */
    searchMode: selectedMode,
    /** Sort stored in the URL (the keyword-mode preference). */
    urlSortOrder: searchState.sortOrder,
    /** Sort sent to the API (relevance for vector modes). */
    sortOrder,
    effectiveSearchMode: effectiveMode,
    parsedSearchQuery: parsed,
    generation,
  };
}

export function useDoBookmarkSearch() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { searchQuery, searchMode, urlSortOrder } = useBookmarkSearchState();
  const isInSearchPage = useInSearchPageStore((val) => val.inSearchPage);
  const timeoutId = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Always merge navigation patches over the latest URL params so a query
  // commit never wipes the mode/sort chosen by another control (and vice
  // versa), even when a debounced timer from the search input is still pending.
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;

  useEffect(() => {
    return () => {
      if (timeoutId.current) {
        clearTimeout(timeoutId.current);
      }
    };
  }, []);

  const navigateToSearch = useCallback(
    (patch: Partial<SearchUrlState>) => {
      const current = parseSearchUrlState(searchParamsRef.current);
      router.replace(buildSearchHref({ ...current, ...patch }));
    },
    [router],
  );

  const doSearch = useCallback(
    (val: string) => {
      timeoutId.current = null;
      navigateToSearch({ query: val });
    },
    [navigateToSearch],
  );

  const debounceSearch = useCallback(
    (val: string) => {
      if (timeoutId.current) {
        clearTimeout(timeoutId.current);
      }
      timeoutId.current = setTimeout(() => {
        doSearch(val);
      }, SEARCH_DEBOUNCE_MS);
    },
    [doSearch],
  );

  const setSearchMode = useCallback(
    (mode: ZBookmarkSearchMode, query?: string) => {
      if (timeoutId.current) {
        clearTimeout(timeoutId.current);
        timeoutId.current = null;
      }
      navigateToSearch({ mode, ...(query !== undefined ? { query } : {}) });
    },
    [navigateToSearch],
  );

  const setSearchSortOrder = useCallback(
    (sortOrder: ZSortOrder) => {
      if (timeoutId.current) {
        clearTimeout(timeoutId.current);
        timeoutId.current = null;
      }
      navigateToSearch({ sortOrder });
    },
    [navigateToSearch],
  );

  return {
    doSearch,
    debounceSearch,
    setSearchMode,
    setSearchSortOrder,
    searchQuery,
    searchMode,
    sortOrder: urlSortOrder,
    isInSearchPage,
  };
}

export function useBookmarkSearch() {
  const api = useTRPC();
  const { searchQuery, effectiveSearchMode, sortOrder, generation } =
    useBookmarkSearchState();

  const input = useMemo(
    () => ({
      text: searchQuery,
      searchMode: effectiveSearchMode,
      sortOrder,
    }),
    [searchQuery, effectiveSearchMode, sortOrder],
  );

  const searchQueryOptions = api.bookmarks.searchBookmarks.infiniteQueryOptions(
    input,
    {
      placeholderData: keepPreviousData,
      gcTime: 0,
      initialCursor: null,
      getNextPageParam: (lastPage) => lastPage.nextCursor,
    },
  );

  const {
    data,
    isPending,
    isPlaceholderData,
    error,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    ...searchQueryOptions,
    // Tag the cache entry with the committed generation. The tRPC key keeps
    // its `bookmarks.searchBookmarks` prefix (so bookmark mutations still
    // invalidate it via `pathFilter()`), while the generation suffix makes
    // every URL state transition a distinct query epoch.
    queryKey: [...searchQueryOptions.queryKey, `generation:${generation}`],
  });

  return {
    error,
    data,
    isPending,
    isPlaceholderData,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  };
}
