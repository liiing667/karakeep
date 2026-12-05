import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { ReadingPosition } from "@karakeep/shared/utils/reading-progress-dom";

import { useTRPC } from "../trpc";

interface UseReadingProgressOptions {
  bookmarkId: string;
  /**
   * A position stored on this device. Mobile callers use it while the server
   * value is unavailable or older, so a position saved offline survives an
   * app restart instead of being replaced by a stale cached query.
   */
  localPosition?:
    | (ReadingPosition & {
        savedAt?: number;
        pending?: boolean;
      })
    | null;
  /** Persist locally before attempting a server save. */
  persistPosition?: (position: ReadingPosition) => void;
  /** Mobile queues saves instead of sending them itself. */
  remoteSave?: boolean;
}

/**
 * Unified reading progress hook for web and mobile.
 *
 * Handles:
 * - Fetching reading progress via its own tRPC query
 * - Capturing initial reading position (stable across query re-fetches)
 * - "Continue reading" banner state and auto-dismiss on scroll past 15%
 * - Lazy saving via onSavePosition (idle, visibility change, unmount)
 * - Deduplication of save calls by offset
 *
 * Pass the returned `onSavePosition` and `onScrollPositionChange` to ScrollProgressTracker.
 */
export function useReadingProgress({
  bookmarkId,
  localPosition,
  persistPosition,
  remoteSave = true,
}: UseReadingProgressOptions) {
  const api = useTRPC();
  const queryClient = useQueryClient();

  const { data: progressData, dataUpdatedAt: progressDataUpdatedAt } = useQuery(
    api.bookmarks.getReadingProgress.queryOptions({ bookmarkId }),
  );

  // A local pending save always wins. A local copy that has already been
  // synced only wins over data fetched before it was written; once the query
  // has newer server data, that is the authoritative position.
  const preferLocalProgress =
    !!localPosition &&
    (localPosition.pending ||
      progressData === undefined ||
      (localPosition.savedAt ?? 0) > progressDataUpdatedAt);

  const readingProgressOffset =
    preferLocalProgress && localPosition
      ? localPosition.offset
      : progressData?.readingProgressOffset;
  const readingProgressAnchor =
    preferLocalProgress && localPosition
      ? localPosition.anchor
      : progressData?.readingProgressAnchor;
  const readingProgressPercent =
    preferLocalProgress && localPosition
      ? localPosition.percent
      : progressData?.readingProgressPercent;

  // Capture initial reading progress on first load — stays stable across re-fetches
  const initialProgressRef = useRef<{
    offset: number | null;
    anchor: string | null;
    percent: number | null;
  } | null>(null);
  const previousBookmarkIdRef = useRef<string | null>(null);
  const lastSavedOffset = useRef<number | null>(null);

  if (previousBookmarkIdRef.current !== bookmarkId) {
    previousBookmarkIdRef.current = bookmarkId;
    initialProgressRef.current = null;
    lastSavedOffset.current = null;
  }

  // Only capture once data has loaded (offset transitions from undefined to a value)
  if (!initialProgressRef.current && readingProgressOffset !== undefined) {
    initialProgressRef.current = {
      offset: readingProgressOffset ?? null,
      anchor: readingProgressAnchor ?? null,
      percent: readingProgressPercent ?? null,
    };
  }

  if (
    lastSavedOffset.current === null &&
    initialProgressRef.current?.offset != null
  ) {
    lastSavedOffset.current = initialProgressRef.current.offset;
  }

  const initialOffset = initialProgressRef.current?.offset ?? null;
  const initialAnchor = initialProgressRef.current?.anchor ?? null;
  const initialPercent = initialProgressRef.current?.percent ?? null;

  // Banner state
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [restoreRequested, setRestoreRequested] = useState(false);
  const showBanner =
    !!initialOffset &&
    initialOffset > 0 &&
    initialPercent != null &&
    initialPercent >= 10 &&
    initialPercent < 100 &&
    !bannerDismissed;

  const bannerVisibleRef = useRef(false);
  bannerVisibleRef.current = showBanner;

  useEffect(() => {
    setBannerDismissed(false);
    setRestoreRequested(false);
  }, [bookmarkId]);

  // Save mutation
  const { mutate: updateProgress } = useMutation(
    api.bookmarks.updateReadingProgress.mutationOptions({
      onSuccess: () => {
        queryClient.invalidateQueries(
          api.bookmarks.getReadingProgress.pathFilter(),
        );
      },
    }),
  );

  // Lazy save — called by ScrollProgressTracker on idle/visibility/beforeunload/unmount
  const onSavePosition = useCallback(
    (position: ReadingPosition) => {
      if (bannerVisibleRef.current) return;
      if (lastSavedOffset.current === position.offset) return;
      lastSavedOffset.current = position.offset;
      if (persistPosition) {
        persistPosition(position);
      }
      if (remoteSave) {
        updateProgress({
          bookmarkId,
          readingProgressOffset: position.offset,
          readingProgressAnchor: position.anchor,
          readingProgressPercent: position.percent,
        });
      }
    },
    [bookmarkId, persistPosition, remoteSave, updateProgress],
  );

  // Responsive — called on every throttled scroll for banner dismissal
  const onScrollPositionChange = useCallback((position: ReadingPosition) => {
    if (bannerVisibleRef.current && position.percent > 15) {
      setBannerDismissed(true);
    }
  }, []);

  const onContinue = useCallback(() => {
    setRestoreRequested(true);
    setBannerDismissed(true);
  }, []);

  const onDismiss = useCallback(() => {
    setBannerDismissed(true);
  }, []);

  return {
    // Banner
    showBanner,
    bannerPercent: initialPercent,
    onContinue,
    onDismiss,
    // ScrollProgressTracker props
    restorePosition: restoreRequested,
    readingProgressOffset: initialOffset,
    readingProgressAnchor: initialAnchor,
    onSavePosition,
    onScrollPositionChange,
  };
}
