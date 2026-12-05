import { useMemo, useSyncExternalStore } from "react";
import { createMMKV } from "react-native-mmkv";
import { z } from "zod";

import { getTRPCClient } from "@karakeep/shared-react/providers/trpc-provider";
import type { ReadingPosition } from "@karakeep/shared/utils/reading-progress-dom";

import type { Settings } from "./settings";
import { getOfflineLibraryScope } from "./offlineLibrary";
import { isUnreachableError } from "./pendingLinks";
import { useSettings } from "./settings";

const PROGRESS_SCHEMA_VERSION = 1 as const;
const RECORD_PREFIX = `progress:v${PROGRESS_SCHEMA_VERSION}:`;
const PENDING_PREFIX = `progress-pending:v${PROGRESS_SCHEMA_VERSION}:`;

const offlineReadingProgressStorage = createMMKV({
  id: "karakeep-offline-reading-progress",
});

const zOfflineReadingProgress = z.object({
  bookmarkId: z.string(),
  offset: z.number().int().nonnegative(),
  anchor: z.string(),
  percent: z.number().int().min(0).max(100),
  savedAt: z.number(),
  pending: z.boolean(),
});

const zPendingBookmarkIds = z.array(z.string());

export type OfflineReadingProgress = z.infer<typeof zOfflineReadingProgress>;

function encodeKeyPart(value: string) {
  return encodeURIComponent(value);
}

function recordKey(scope: string, bookmarkId: string) {
  return `${RECORD_PREFIX}${encodeKeyPart(scope)}:${encodeKeyPart(bookmarkId)}`;
}

function pendingKey(scope: string) {
  return `${PENDING_PREFIX}${encodeKeyPart(scope)}`;
}

function parseProgress(
  raw: string | undefined,
  bookmarkId: string,
): OfflineReadingProgress | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const result = zOfflineReadingProgress.safeParse(JSON.parse(raw));
    return result.success && result.data.bookmarkId === bookmarkId
      ? result.data
      : undefined;
  } catch {
    return undefined;
  }
}

function readProgress(scope: string, bookmarkId: string) {
  return parseProgress(
    offlineReadingProgressStorage.getString(recordKey(scope, bookmarkId)),
    bookmarkId,
  );
}

function writeProgress(scope: string, progress: OfflineReadingProgress) {
  offlineReadingProgressStorage.set(
    recordKey(scope, progress.bookmarkId),
    JSON.stringify(progress),
  );
}

function parsePendingBookmarkIds(raw: string | undefined) {
  if (!raw) {
    return [];
  }
  try {
    const result = zPendingBookmarkIds.safeParse(JSON.parse(raw));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

function getPendingBookmarkIds(scope: string) {
  return parsePendingBookmarkIds(
    offlineReadingProgressStorage.getString(pendingKey(scope)),
  );
}

function writePendingBookmarkIds(scope: string, bookmarkIds: string[]) {
  const key = pendingKey(scope);
  const unique = [...new Set(bookmarkIds)];
  if (unique.length === 0) {
    offlineReadingProgressStorage.remove(key);
  } else {
    offlineReadingProgressStorage.set(key, JSON.stringify(unique));
  }
}

function markPending(scope: string, bookmarkId: string) {
  writePendingBookmarkIds(scope, [...getPendingBookmarkIds(scope), bookmarkId]);
}

function clearPendingIfDone(scope: string, bookmarkId: string) {
  if (readProgress(scope, bookmarkId)?.pending) {
    return;
  }
  writePendingBookmarkIds(
    scope,
    getPendingBookmarkIds(scope).filter((id) => id !== bookmarkId),
  );
}

/**
 * Stores the reader's position immediately. A position saved while offline
 * must still be there after the app is killed, before any network retry.
 */
export function saveOfflineReadingProgress(
  scope: string,
  bookmarkId: string,
  position: ReadingPosition,
) {
  writeProgress(scope, {
    bookmarkId,
    offset: position.offset,
    anchor: position.anchor,
    percent: position.percent,
    savedAt: Date.now(),
    pending: true,
  });
  markPending(scope, bookmarkId);
}

export function getOfflineReadingProgress(
  scope: string,
  bookmarkId: string,
): OfflineReadingProgress | undefined {
  return readProgress(scope, bookmarkId);
}

export function useOfflineReadingProgress(
  scope: string,
  bookmarkId: string,
): OfflineReadingProgress | undefined {
  const getSnapshot = () =>
    offlineReadingProgressStorage.getString(recordKey(scope, bookmarkId));
  const raw = useSyncExternalStore(
    subscribeToOfflineReadingProgress,
    getSnapshot,
    getSnapshot,
  );
  return useMemo(() => parseProgress(raw, bookmarkId), [bookmarkId, raw]);
}

function isCurrentSession(settings: Settings) {
  return (
    !!settings.apiKey &&
    useSettings.getState().settings.settings.apiKey === settings.apiKey
  );
}

function errorCode(error: unknown) {
  if (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "code" in error.data &&
    typeof error.data.code === "string"
  ) {
    return error.data.code;
  }
  return undefined;
}

let flushing: Promise<number> | undefined;

/** Sends the latest local position for each bookmark that has one. */
export function flushPendingReadingProgress(settings: Settings) {
  flushing ??= flush(settings).finally(() => {
    flushing = undefined;
  });
  return flushing;
}

async function flush(settings: Settings) {
  const scope = getOfflineLibraryScope(settings);
  const client = getTRPCClient(settings);
  let saved = 0;

  for (const bookmarkId of getPendingBookmarkIds(scope)) {
    if (!isCurrentSession(settings)) {
      return saved;
    }
    const progress = readProgress(scope, bookmarkId);
    if (!progress?.pending) {
      clearPendingIfDone(scope, bookmarkId);
      continue;
    }
    const sentSavedAt = progress.savedAt;

    try {
      await client.bookmarks.updateReadingProgress.mutate({
        bookmarkId,
        readingProgressOffset: progress.offset,
        readingProgressAnchor: progress.anchor,
        readingProgressPercent: progress.percent,
      });
    } catch (error) {
      if (isUnreachableError(error)) {
        return saved;
      }
      const code = errorCode(error);
      if (code === "BAD_REQUEST" || code === "NOT_FOUND") {
        // The bookmark is gone or can no longer carry progress. Keeping the
        // record would retry forever.
        offlineReadingProgressStorage.remove(recordKey(scope, bookmarkId));
        clearPendingIfDone(scope, bookmarkId);
        continue;
      }
      if (code !== undefined) {
        return saved;
      }
    }

    if (!isCurrentSession(settings)) {
      return saved;
    }
    // Re-read: the reader may have moved on while the request was in flight.
    const current = readProgress(scope, bookmarkId);
    if (current) {
      writeProgress(scope, {
        ...current,
        pending: current.savedAt !== sentSavedAt,
      });
    }
    clearPendingIfDone(scope, bookmarkId);
    saved++;
  }

  return saved;
}

function subscribeToOfflineReadingProgress(onStoreChange: () => void) {
  const listener = offlineReadingProgressStorage.addOnValueChangedListener(
    () => {
      onStoreChange();
    },
  );
  return () => listener.remove();
}

export function getPendingReadingProgressCount(scope: string) {
  return getPendingBookmarkIds(scope).filter(
    (bookmarkId) => readProgress(scope, bookmarkId)?.pending,
  ).length;
}

export function usePendingReadingProgressCount(scope: string) {
  const getSnapshot = () => getPendingReadingProgressCount(scope);
  return useSyncExternalStore(
    subscribeToOfflineReadingProgress,
    getSnapshot,
    getSnapshot,
  );
}

export function clearOfflineReadingProgress() {
  offlineReadingProgressStorage.clearAll();
}

export const clearPendingReadingProgress = clearOfflineReadingProgress;
