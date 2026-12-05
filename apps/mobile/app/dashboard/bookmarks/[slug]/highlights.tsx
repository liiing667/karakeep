import HighlightList from "@/components/highlights/HighlightList";
import QueryPageState from "@/components/QueryPageState";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { HeaderTextButton } from "@/components/ui/SheetHeader";
import { useTranslation } from "@/lib/i18n/hooks";
import {
  mergeHighlights,
  useOfflineHighlightRecords,
} from "@/lib/offlineHighlights";
import { getOfflineLibraryScope } from "@/lib/offlineLibrary";
import useAppSettings from "@/lib/settings";

import { useTRPC } from "@karakeep/shared-react/trpc";

export default function BookmarkHighlightsPage() {
  const { slug } = useLocalSearchParams();
  const api = useTRPC();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { settings } = useAppSettings();

  if (typeof slug !== "string") {
    throw new Error("Unexpected param type");
  }

  const { data, isPending, isPlaceholderData, error, refetch } = useQuery(
    api.highlights.getForBookmark.queryOptions({
      bookmarkId: slug,
    }),
  );
  const offlineHighlights = useOfflineHighlightRecords(
    getOfflineLibraryScope(settings),
    slug,
  );
  const highlights = mergeHighlights(data?.highlights ?? [], offlineHighlights);

  if (!data && offlineHighlights.length === 0) {
    return <QueryPageState error={error} onRetry={() => refetch()} />;
  }

  const onRefresh = () => {
    queryClient.invalidateQueries(
      api.highlights.getForBookmark.queryFilter({
        bookmarkId: slug,
      }),
    );
  };

  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () => (
            <HeaderTextButton
              label={t("bookmarks.done")}
              emphasized
              onPress={() => router.back()}
            />
          ),
        }}
      />
      <HighlightList
        highlights={highlights}
        onRefresh={onRefresh}
        isRefreshing={isPending || isPlaceholderData}
      />
    </>
  );
}
