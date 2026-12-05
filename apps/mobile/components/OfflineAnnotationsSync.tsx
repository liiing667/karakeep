import { useEffect } from "react";
import { getOfflineLibraryScope } from "@/lib/offlineLibrary";
import {
  flushPendingHighlights,
  getPendingHighlightCount,
  usePendingHighlightCount,
} from "@/lib/offlineHighlights";
import {
  flushPendingReadingProgress,
  getPendingReadingProgressCount,
  usePendingReadingProgressCount,
} from "@/lib/offlineReadingProgress";
import useAppSettings from "@/lib/settings";
import { useConnectionStatus } from "@/lib/useConnectionStatus";
import { useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@karakeep/shared-react/trpc";

// Rate limits and timeouts can leave writes queued while the server still
// looks reachable, so retry even if no connectivity event follows.
const RETRY_DELAY = 60_000;

/**
 * Sends highlights and reading positions written while the server was
 * unreachable. Both are stored on the device first, so an app restart in
 * between keeps showing the same state until the write gets through.
 */
export function OfflineAnnotationsSync() {
  const status = useConnectionStatus();
  const { settings } = useAppSettings();
  const scope = getOfflineLibraryScope(settings);
  const pendingHighlights = usePendingHighlightCount(scope) > 0;
  const pendingProgress = usePendingReadingProgressCount(scope) > 0;
  const api = useTRPC();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (
      status !== "online" ||
      !settings.apiKey ||
      (!pendingHighlights && !pendingProgress)
    ) {
      return;
    }

    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const sync = async () => {
      let highlightsSynced = 0;
      let progressSynced = 0;
      if (pendingHighlights) {
        highlightsSynced = await flushPendingHighlights(settings);
      }
      if (pendingProgress) {
        progressSynced = await flushPendingReadingProgress(settings);
      }

      if (highlightsSynced > 0) {
        queryClient.invalidateQueries(
          api.highlights.getForBookmark.pathFilter(),
        );
        queryClient.invalidateQueries(api.highlights.getAll.pathFilter());
      }
      if (progressSynced > 0) {
        queryClient.invalidateQueries(
          api.bookmarks.getReadingProgress.pathFilter(),
        );
      }
      if (!active) {
        return;
      }

      // Something stopped the pass without an obvious connectivity change
      // (a timeout, rate limiting, or a request that was already in flight).
      if (
        getPendingHighlightCount(scope) > 0 ||
        getPendingReadingProgressCount(scope) > 0
      ) {
        retry = setTimeout(() => void sync(), RETRY_DELAY);
      }
    };

    void sync();
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [pendingHighlights, pendingProgress, scope, status]);

  return null;
}
