import { useMemo, useSyncExternalStore } from "react";
import { createMMKV } from "react-native-mmkv";
import { z } from "zod";

import { getTRPCClient } from "@karakeep/shared-react/providers/trpc-provider";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import type { ZBookmark } from "@karakeep/shared/types/bookmarks";
import { zHighlightColorSchema } from "@karakeep/shared/types/highlights";
import type { ZHighlightColor } from "@karakeep/shared/types/highlights";
import { resolveHighlightRange } from "@karakeep/shared/utils/highlight-anchoring";
import type { HighlightAnchor } from "@karakeep/shared/utils/highlight-anchoring";
import { htmlToTextContent } from "@karakeep/shared/utils/htmlText";

import type { Settings } from "./settings";
import {
  getOfflineLibraryItems,
  getOfflineLibraryScope,
  OFFLINE_LIBRARY_SCHEMA_VERSION,
  saveOfflineArticle,
} from "./offlineLibrary";
import { isUnreachableError } from "./pendingLinks";
import { useSettings } from "./settings";

// Bump when the persisted shape changes. Older records are simply invisible,
// so a half-migrated queue can never upload the wrong offsets.
export const OFFLINE_HIGHLIGHTS_SCHEMA_VERSION = 1 as const;

const RECORD_PREFIX = `highlights:v${OFFLINE_HIGHLIGHTS_SCHEMA_VERSION}:`;
const PENDING_PREFIX = `pending:v${OFFLINE_HIGHLIGHTS_SCHEMA_VERSION}:`;
const INDEX_PREFIX = `records:v${OFFLINE_HIGHLIGHTS_SCHEMA_VERSION}:`;
export const LOCAL_HIGHLIGHT_ID_PREFIX = "local:";

const offlineHighlightsStorage = createMMKV({
  id: "karakeep-offline-highlights",
});

let storageRevision = 0;

const zOfflineHighlight = z.object({
  localId: z.string(),
  serverId: z.string().nullable(),
  bookmarkId: z.string(),
  startOffset: z.number().int().nonnegative(),
  endOffset: z.number().int().nonnegative(),
  color: zHighlightColorSchema,
  text: z.string().nullable(),
  prefix: z.string().nullable(),
  suffix: z.string().nullable(),
  note: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  // The article's crawledAt when the highlight was made. It is informational
  // only: the quote/context is what re-anchors the highlight to a new version.
  articleVersion: z.number().nullable(),
  syncState: z.enum([
    "pending-create",
    "pending-update",
    "pending-delete",
    "synced",
  ]),
});

const zOfflineHighlightRecords = z.array(zOfflineHighlight);
const zPendingBookmarkIds = z.array(z.string());

export type OfflineHighlight = z.infer<typeof zOfflineHighlight>;
export interface NewOfflineHighlight {
  bookmarkId: string;
  startOffset: number;
  endOffset: number;
  color: ZHighlightColor;
  text: string | null;
  prefix?: string | null;
  suffix?: string | null;
  note?: string | null;
  articleVersion?: number | null;
  /** Ignored; the local id is assigned here. */
  id?: string;
}

/** The subset of a server highlight the reader needs to draw and edit. */
export interface MergeableHighlight {
  id: string;
  startOffset: number;
  endOffset: number;
  color: ZHighlightColor;
  text: string | null;
  prefix?: string | null;
  suffix?: string | null;
  note?: string | null;
  userId?: string;
  createdAt?: Date;
}

export interface OfflineHighlightView extends MergeableHighlight {
  bookmarkId: string;
  userId: string;
  createdAt: Date;
  prefix: string | null;
  suffix: string | null;
  note: string | null;
}

function encodeKeyPart(value: string) {
  return encodeURIComponent(value);
}

function recordKey(scope: string, bookmarkId: string) {
  return `${RECORD_PREFIX}${encodeKeyPart(scope)}:${encodeKeyPart(bookmarkId)}`;
}

function pendingKey(scope: string) {
  return `${PENDING_PREFIX}${encodeKeyPart(scope)}`;
}

function indexKey(scope: string) {
  return `${INDEX_PREFIX}${encodeKeyPart(scope)}`;
}

function parseRecords(
  raw: string | undefined,
  bookmarkId: string,
): OfflineHighlight[] {
  if (!raw) {
    return [];
  }
  try {
    const result = zOfflineHighlightRecords.safeParse(JSON.parse(raw));
    if (!result.success) {
      return [];
    }
    return result.data.filter((record) => record.bookmarkId === bookmarkId);
  } catch {
    return [];
  }
}

function readRecords(scope: string, bookmarkId: string) {
  return parseRecords(
    offlineHighlightsStorage.getString(recordKey(scope, bookmarkId)),
    bookmarkId,
  );
}

function writeRecords(
  scope: string,
  bookmarkId: string,
  records: OfflineHighlight[],
) {
  storageRevision++;
  const key = recordKey(scope, bookmarkId);
  if (records.length === 0) {
    offlineHighlightsStorage.remove(key);
  } else {
    offlineHighlightsStorage.set(key, JSON.stringify(records));
  }
  const indexed = parsePendingBookmarkIds(
    offlineHighlightsStorage.getString(indexKey(scope)),
  );
  const nextIndex = records.length
    ? indexed.includes(bookmarkId)
      ? indexed
      : [...indexed, bookmarkId]
    : indexed.filter((id) => id !== bookmarkId);
  writePendingBookmarkIdsFor(indexKey(scope), nextIndex);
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
    offlineHighlightsStorage.getString(pendingKey(scope)),
  );
}

function writePendingBookmarkIds(scope: string, bookmarkIds: string[]) {
  writePendingBookmarkIdsFor(pendingKey(scope), bookmarkIds);
}

function writePendingBookmarkIdsFor(key: string, bookmarkIds: string[]) {
  const unique = [...new Set(bookmarkIds)];
  if (unique.length === 0) {
    offlineHighlightsStorage.remove(key);
  } else {
    offlineHighlightsStorage.set(key, JSON.stringify(unique));
  }
}

function markBookmarkPending(scope: string, bookmarkId: string) {
  writePendingBookmarkIds(scope, [...getPendingBookmarkIds(scope), bookmarkId]);
}

function clearBookmarkPendingIfDone(scope: string, bookmarkId: string) {
  const hasPending = readRecords(scope, bookmarkId).some(
    (record) => record.syncState !== "synced",
  );
  if (hasPending) {
    return;
  }
  writePendingBookmarkIds(
    scope,
    getPendingBookmarkIds(scope).filter((id) => id !== bookmarkId),
  );
}

function updateRecords(
  scope: string,
  bookmarkId: string,
  update: (records: OfflineHighlight[]) => OfflineHighlight[],
) {
  const next = update(readRecords(scope, bookmarkId));
  writeRecords(scope, bookmarkId, next);
  if (next.some((record) => record.syncState !== "synced")) {
    markBookmarkPending(scope, bookmarkId);
  } else {
    clearBookmarkPendingIfDone(scope, bookmarkId);
  }
}

function makeLocalId() {
  return `${LOCAL_HIGHLIGHT_ID_PREFIX}${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

function normalizeNullableString(value: string | null | undefined) {
  return value ?? null;
}

function findRecord(
  records: OfflineHighlight[],
  highlightId: string,
): OfflineHighlight | undefined {
  return records.find(
    (record) =>
      record.localId === highlightId || record.serverId === highlightId,
  );
}

/**
 * Writes a highlight on the device immediately. The create is sent once the
 * server is reachable, and its anchor is re-resolved against the article body
 * the server has at that point.
 */
export function createOfflineHighlight(
  scope: string,
  highlight: NewOfflineHighlight,
): OfflineHighlight {
  const now = Date.now();
  const record: OfflineHighlight = {
    localId: makeLocalId(),
    serverId: null,
    bookmarkId: highlight.bookmarkId,
    startOffset: highlight.startOffset,
    endOffset: highlight.endOffset,
    color: highlight.color,
    text: normalizeNullableString(highlight.text),
    prefix: normalizeNullableString(highlight.prefix),
    suffix: normalizeNullableString(highlight.suffix),
    note: normalizeNullableString(highlight.note),
    createdAt: now,
    updatedAt: now,
    articleVersion: highlight.articleVersion ?? null,
    syncState: "pending-create",
  };
  updateRecords(scope, highlight.bookmarkId, (records) => [...records, record]);
  return record;
}

function resolveScope(scopeOrSettings: string | Settings) {
  return typeof scopeOrSettings === "string"
    ? scopeOrSettings
    : getOfflineLibraryScope(scopeOrSettings);
}

/** Queue-name alias; accepts either a scope or the current settings. */
export function queuePendingHighlight(
  scopeOrSettings: string | Settings,
  highlight: NewOfflineHighlight,
) {
  if (
    typeof scopeOrSettings !== "string" &&
    !isCurrentSession(scopeOrSettings)
  ) {
    return undefined;
  }
  return createOfflineHighlight(resolveScope(scopeOrSettings), highlight);
}

export const queueHighlight = queuePendingHighlight;

/**
 * Records a colour/note change. Local highlights that haven't reached the
 * server yet are edited in place; saved highlights get an override that hides
 * the stale server value until the update is sent.
 */
export function updateOfflineHighlight(
  scope: string,
  highlight: MergeableHighlight & { bookmarkId: string },
) {
  const now = Date.now();
  updateRecords(scope, highlight.bookmarkId, (records) => {
    const current = findRecord(records, highlight.id);
    if (current) {
      return records.map((record) =>
        record === current
          ? {
              ...record,
              color: highlight.color,
              note:
                highlight.note === undefined
                  ? record.note
                  : normalizeNullableString(highlight.note),
              updatedAt: now,
              syncState:
                record.serverId === null ? "pending-create" : "pending-update",
            }
          : record,
      );
    }

    // A server highlight the user edited offline: store just the override.
    const override: OfflineHighlight = {
      localId: highlight.id,
      serverId: highlight.id,
      bookmarkId: highlight.bookmarkId,
      startOffset: highlight.startOffset,
      endOffset: highlight.endOffset,
      color: highlight.color,
      text: normalizeNullableString(highlight.text),
      prefix: normalizeNullableString(highlight.prefix),
      suffix: normalizeNullableString(highlight.suffix),
      note: normalizeNullableString(highlight.note),
      createdAt: now,
      updatedAt: now,
      articleVersion: null,
      syncState: "pending-update",
    };
    return [...records, override];
  });
}

export function queuePendingHighlightUpdate(
  scopeOrSettings: string | Settings,
  highlight: MergeableHighlight & { bookmarkId: string },
) {
  if (
    typeof scopeOrSettings !== "string" &&
    !isCurrentSession(scopeOrSettings)
  ) {
    return;
  }
  return updateOfflineHighlight(resolveScope(scopeOrSettings), highlight);
}

export const queueHighlightUpdate = queuePendingHighlightUpdate;

/**
 * Removes a highlight locally straight away and queues the server delete when
 * there is one. A highlight that never left the device needs no request.
 */
export function deleteOfflineHighlight(
  scope: string,
  bookmarkId: string,
  highlightId: string,
) {
  const now = Date.now();
  updateRecords(scope, bookmarkId, (records) => {
    const current = findRecord(records, highlightId);
    if (!current) {
      // A server highlight with no local override: remember the deletion so
      // the reader stops drawing it before the request lands.
      return [
        ...records,
        {
          localId: highlightId,
          serverId: highlightId,
          bookmarkId,
          startOffset: 0,
          endOffset: 0,
          color: "yellow",
          text: null,
          prefix: null,
          suffix: null,
          note: null,
          createdAt: now,
          updatedAt: now,
          articleVersion: null,
          syncState: "pending-delete",
        },
      ];
    }

    if (current.serverId === null) {
      return records.filter((record) => record !== current);
    }
    return records.map((record) =>
      record === current
        ? { ...record, updatedAt: now, syncState: "pending-delete" }
        : record,
    );
  });
}

export function queuePendingHighlightDelete(
  scopeOrSettings: string | Settings,
  bookmarkId: string,
  highlightId: string,
) {
  if (
    typeof scopeOrSettings !== "string" &&
    !isCurrentSession(scopeOrSettings)
  ) {
    return;
  }
  return deleteOfflineHighlight(
    resolveScope(scopeOrSettings),
    bookmarkId,
    highlightId,
  );
}

export const queueHighlightDelete = queuePendingHighlightDelete;

export function getOfflineHighlightRecords(
  scope: string,
  bookmarkId: string,
): OfflineHighlight[] {
  return readRecords(scope, bookmarkId);
}

export function getOfflineHighlights(
  scope: string,
  bookmarkId: string,
): OfflineHighlight[] {
  return readRecords(scope, bookmarkId).filter(
    (record) => record.syncState !== "pending-delete",
  );
}

export function hasOfflineHighlight(
  scope: string,
  bookmarkId: string,
  highlightId: string,
) {
  return findRecord(readRecords(scope, bookmarkId), highlightId) !== undefined;
}

export function getPendingHighlights(scope: string): OfflineHighlight[] {
  const pending: OfflineHighlight[] = [];
  for (const bookmarkId of getPendingBookmarkIds(scope)) {
    pending.push(
      ...readRecords(scope, bookmarkId).filter(
        (record) => record.syncState !== "synced",
      ),
    );
  }
  return pending;
}

export function getAllOfflineHighlightRecords(
  scope: string,
): OfflineHighlight[] {
  return parsePendingBookmarkIds(
    offlineHighlightsStorage.getString(indexKey(scope)),
  ).flatMap((bookmarkId) => readRecords(scope, bookmarkId));
}

function localHighlightView(record: OfflineHighlight): OfflineHighlightView {
  return {
    id: record.serverId ?? record.localId,
    bookmarkId: record.bookmarkId,
    startOffset: record.startOffset,
    endOffset: record.endOffset,
    color: record.color,
    text: record.text,
    prefix: record.prefix,
    suffix: record.suffix,
    note: record.note,
    userId: "local",
    createdAt: new Date(record.createdAt),
  };
}

/**
 * Overlays local writes onto the server's highlights. Pending edits replace
 * the server row, tombstones hide it, and synced copies step aside once the
 * server has the same id.
 */
export function mergeHighlights<T extends MergeableHighlight>(
  serverHighlights: readonly T[],
  records: readonly OfflineHighlight[],
): (T | OfflineHighlightView)[] {
  let merged: (T | OfflineHighlightView)[] = [...serverHighlights];
  const serverIds = new Set(serverHighlights.map((highlight) => highlight.id));

  for (const record of records) {
    if (record.syncState === "pending-delete") {
      const id = record.serverId ?? record.localId;
      merged = merged.filter((highlight) => highlight.id !== id);
      continue;
    }

    const view = localHighlightView(record);
    if (record.syncState === "pending-create") {
      if (record.serverId && serverIds.has(record.serverId)) {
        continue;
      }
      merged.push(view);
      continue;
    }

    if (record.syncState === "pending-update") {
      if (record.serverId) {
        merged = merged.filter((highlight) => highlight.id !== record.serverId);
      }
      merged.push(view);
      continue;
    }

    // Synced and still present on the server: let the server copy win.
    if (record.serverId && serverIds.has(record.serverId)) {
      continue;
    }
    merged.push(view);
  }

  return merged;
}

export function getPendingHighlightCount(scope: string) {
  return getPendingHighlights(scope).length;
}

function subscribeToOfflineHighlights(onStoreChange: () => void) {
  const listener = offlineHighlightsStorage.addOnValueChangedListener(() => {
    storageRevision++;
    onStoreChange();
  });
  return () => listener.remove();
}

export function useOfflineHighlightRecords(scope: string, bookmarkId: string) {
  const getSnapshot = () =>
    offlineHighlightsStorage.getString(recordKey(scope, bookmarkId));
  const raw = useSyncExternalStore(
    subscribeToOfflineHighlights,
    getSnapshot,
    getSnapshot,
  );
  return useMemo(() => parseRecords(raw, bookmarkId), [bookmarkId, raw]);
}

export function useOfflineHighlights(scope: string, bookmarkId: string) {
  const records = useOfflineHighlightRecords(scope, bookmarkId);
  return useMemo(
    () => records.filter((record) => record.syncState !== "pending-delete"),
    [records],
  );
}

export function usePendingHighlightCount(scope: string) {
  const getSnapshot = () => getPendingHighlightCount(scope);
  return useSyncExternalStore(
    subscribeToOfflineHighlights,
    getSnapshot,
    getSnapshot,
  );
}

const allRecordsCache = new Map<
  string,
  { revision: number; records: OfflineHighlight[] }
>();

function getAllOfflineHighlightRecordsSnapshot(scope: string) {
  let cached = allRecordsCache.get(scope);
  if (!cached || cached.revision !== storageRevision) {
    cached = {
      revision: storageRevision,
      records: getAllOfflineHighlightRecords(scope),
    };
    allRecordsCache.set(scope, cached);
  }
  return cached.records;
}

export function useAllOfflineHighlightRecords(scope: string) {
  const getSnapshot = () => getAllOfflineHighlightRecordsSnapshot(scope);
  return useSyncExternalStore(
    subscribeToOfflineHighlights,
    getSnapshot,
    getSnapshot,
  );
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

function articleText(bookmark: ZBookmark): string | null {
  if (bookmark.content.type === BookmarkTypes.LINK) {
    return typeof bookmark.content.htmlContent === "string"
      ? htmlToTextContent(bookmark.content.htmlContent)
      : null;
  }
  if (bookmark.content.type === BookmarkTypes.TEXT) {
    return bookmark.content.text;
  }
  return null;
}

function resolveAnchor(
  record: OfflineHighlight,
  text: string,
): { startOffset: number; endOffset: number } | undefined {
  const anchor: HighlightAnchor = {
    startOffset: record.startOffset,
    endOffset: record.endOffset,
    text: record.text,
    prefix: record.prefix,
    suffix: record.suffix,
  };
  const resolved = resolveHighlightRange(text, anchor);
  return resolved ?? undefined;
}

async function refreshOfflineCopy(scope: string, bookmark: ZBookmark) {
  try {
    const stored = getOfflineLibraryItems(scope).find(
      (item) => item.bookmarkId === bookmark.id,
    );
    if (!stored) {
      return;
    }
    saveOfflineArticle(
      scope,
      {
        schemaVersion: OFFLINE_LIBRARY_SCHEMA_VERSION,
        bookmarkId: bookmark.id,
        savedAt: stored.savedAt,
        bookmark,
      },
      stored.source,
    );
  } catch {
    // The copy predates this refresh or the new crawl has no reader body.
    // The highlight sync can still proceed.
  }
}

let flushing: Promise<number> | undefined;

/**
 * Sends queued highlight writes, oldest bookmark first. Before creating a
 * highlight, the article is fetched again and the stored quote/context is
 * resolved against that body: a recrawl moves the article's paragraphs, so
 * the offsets captured offline are only a hint by the time the request lands.
 *
 * Stops at the first write the server can't take right now, leaving the rest
 * for the next attempt.
 */
export function flushPendingHighlights(settings: Settings) {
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

    let bookmark: ZBookmark | undefined;
    let text: string | null | undefined;
    let loadedArticle = false;

    const loadArticle = async () => {
      if (loadedArticle) {
        return;
      }
      loadedArticle = true;
      try {
        bookmark = await client.bookmarks.getBookmark.query({
          bookmarkId,
          includeContent: true,
        });
        text = articleText(bookmark);
        if (bookmark && text) {
          await refreshOfflineCopy(scope, bookmark);
        }
      } catch {
        // Re-anchoring without the fresh body falls back to the stored
        // offsets; the server can still accept the highlight.
        text = null;
      }
    };

    for (const record of readRecords(scope, bookmarkId)) {
      if (!isCurrentSession(settings)) {
        return saved;
      }
      if (record.syncState === "synced") {
        continue;
      }

      if (record.syncState === "pending-delete") {
        if (record.serverId) {
          try {
            await client.highlights.delete.mutate({
              highlightId: record.serverId,
            });
          } catch (error) {
            if (isUnreachableError(error)) {
              return saved;
            }
            const code = errorCode(error);
            if (code !== "NOT_FOUND" && code !== "BAD_REQUEST") {
              return saved;
            }
          }
        }
        if (!isCurrentSession(settings)) {
          return saved;
        }
        updateRecords(scope, bookmarkId, (records) =>
          records.filter((current) => current.localId !== record.localId),
        );
        clearBookmarkPendingIfDone(scope, bookmarkId);
        saved++;
        continue;
      }

      if (record.syncState === "pending-create") {
        await loadArticle();
        const resolved =
          text === null || text === undefined
            ? undefined
            : resolveAnchor(record, text);
        const sentUpdatedAt = record.updatedAt;
        try {
          const created = await client.highlights.create.mutate({
            bookmarkId,
            startOffset: resolved?.startOffset ?? record.startOffset,
            endOffset: resolved?.endOffset ?? record.endOffset,
            color: record.color,
            text: record.text,
            prefix: record.prefix,
            suffix: record.suffix,
            note: record.note,
          });
          if (!isCurrentSession(settings)) {
            return saved;
          }
          updateRecords(scope, bookmarkId, (records) =>
            records.map((current) => {
              if (current.localId !== record.localId) {
                return current;
              }
              // A note typed while the request was in flight still needs its
              // own update after the create.
              const changedSinceSend = current.updatedAt !== sentUpdatedAt;
              return {
                ...current,
                serverId: created.id,
                startOffset: resolved?.startOffset ?? current.startOffset,
                endOffset: resolved?.endOffset ?? current.endOffset,
                articleVersion:
                  bookmark &&
                  bookmark.content.type === BookmarkTypes.LINK &&
                  bookmark.content.crawledAt
                    ? bookmark.content.crawledAt.getTime()
                    : current.articleVersion,
                syncState:
                  current.syncState === "pending-delete"
                    ? "pending-delete"
                    : changedSinceSend
                      ? "pending-update"
                      : "synced",
              };
            }),
          );
          saved++;
        } catch (error) {
          if (isUnreachableError(error)) {
            return saved;
          }
          const code = errorCode(error);
          if (code === "BAD_REQUEST" || code === "NOT_FOUND") {
            updateRecords(scope, bookmarkId, (records) =>
              records.filter((current) => current.localId !== record.localId),
            );
            continue;
          }
          return saved;
        }
        continue;
      }

      // pending-update
      if (!record.serverId) {
        updateRecords(scope, bookmarkId, (records) =>
          records.map((current) =>
            current.localId === record.localId
              ? { ...current, syncState: "pending-create" }
              : current,
          ),
        );
        continue;
      }
      const sentUpdatedAt = record.updatedAt;
      try {
        await client.highlights.update.mutate({
          highlightId: record.serverId,
          color: record.color,
          note: record.note,
        });
        if (!isCurrentSession(settings)) {
          return saved;
        }
        updateRecords(scope, bookmarkId, (records) =>
          records.map((current) =>
            current.localId === record.localId
              ? {
                  ...current,
                  syncState:
                    current.syncState === "pending-delete"
                      ? "pending-delete"
                      : current.updatedAt === sentUpdatedAt
                        ? "synced"
                        : "pending-update",
                }
              : current,
          ),
        );
        saved++;
      } catch (error) {
        if (isUnreachableError(error)) {
          return saved;
        }
        const code = errorCode(error);
        if (code === "NOT_FOUND" || code === "BAD_REQUEST") {
          updateRecords(scope, bookmarkId, (records) =>
            records.filter((current) => current.localId !== record.localId),
          );
          continue;
        }
        return saved;
      }
    }

    clearBookmarkPendingIfDone(scope, bookmarkId);
  }

  return saved;
}

export function clearPendingHighlights() {
  storageRevision++;
  offlineHighlightsStorage.clearAll();
}

export const clearOfflineHighlights = clearPendingHighlights;
