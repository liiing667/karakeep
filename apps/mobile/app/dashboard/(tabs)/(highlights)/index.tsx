import HighlightList from "@/components/highlights/HighlightList";
import QueryPageState from "@/components/QueryPageState";
import { getOfflineLibraryScope } from "@/lib/offlineLibrary";
import {
  mergeHighlights,
  useAllOfflineHighlightRecords,
} from "@/lib/offlineHighlights";
import useAppSettings from "@/lib/settings";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@karakeep/shared-react/trpc";

export default function Highlights() {
  const api = useTRPC();
  const queryClient = useQueryClient();
  const { settings } = useAppSettings();
  const localHighlights = useAllOfflineHighlightRecords(
    getOfflineLibraryScope(settings),
  );
  const {
    data,
    isPending,
    isPlaceholderData,
    error,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery(
    api.highlights.getAll.infiniteQueryOptions(
      {},
      {
        initialCursor: null,
        getNextPageParam: (lastPage) => lastPage.nextCursor,
      },
    ),
  );

  if (!data && localHighlights.length === 0) {
    return <QueryPageState error={error} onRetry={() => refetch()} />;
  }
  const highlights = mergeHighlights(
    data?.pages.flatMap((p) => p.highlights) ?? [],
    localHighlights,
  );

  const onRefresh = () => {
    queryClient.invalidateQueries(api.highlights.getAll.pathFilter());
  };

  const onEndReached = () => {
    if (!hasNextPage || isFetching) {
      return;
    }
    void fetchNextPage({ cancelRefetch: false });
  };

  return (
    <HighlightList
      highlights={highlights}
      onRefresh={onRefresh}
      fetchNextPage={onEndReached}
      isFetchingNextPage={isFetchingNextPage}
      isRefreshing={isPending || isPlaceholderData}
    />
  );
}
