import { and, desc, eq, inArray, lt, or } from "drizzle-orm";

import type { DB } from "@karakeep/db";
import {
  aiTaggingBatches,
  bookmarks,
  bookmarkLinks,
  bookmarkTags,
  tagsOnBookmarks,
} from "@karakeep/db/schema";
import type {
  ZAiTaggingBatch,
  ZAiTaggingBatchStatus,
  ZAiTaggingBatchTrigger,
  ZAiTaggingBatchWithBookmark,
} from "@karakeep/shared/types/aiTagging";
import { normalizeTagKey } from "@karakeep/shared/utils/tag";

const MAX_ERROR_LENGTH = 2000;

export function truncateBatchError(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : JSON.stringify(error);
  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH)}…`
    : message;
}

function mapBatch(row: typeof aiTaggingBatches.$inferSelect): ZAiTaggingBatch {
  return {
    id: row.id,
    userId: row.userId,
    bookmarkId: row.bookmarkId,
    status: row.status as ZAiTaggingBatchStatus,
    trigger: row.trigger as ZAiTaggingBatchTrigger,
    attempt: row.attempt,
    retryOfBatchId: row.retryOfBatchId,
    suggestedTags: row.suggestedTags ?? [],
    appliedTagIds: row.appliedTagIds ?? [],
    error: row.error,
    totalTokens: row.totalTokens,
    model: row.model,
    jobId: row.jobId,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

export async function createAiTaggingBatch(
  db: DB,
  params: {
    userId: string;
    bookmarkId: string;
    trigger: ZAiTaggingBatchTrigger;
    retryOfBatchId?: string | null;
    status?: ZAiTaggingBatchStatus;
  },
): Promise<ZAiTaggingBatch> {
  const [row] = await db
    .insert(aiTaggingBatches)
    .values({
      userId: params.userId,
      bookmarkId: params.bookmarkId,
      trigger: params.trigger,
      retryOfBatchId: params.retryOfBatchId ?? null,
      status: params.status ?? "pending",
    })
    .returning();
  return mapBatch(row);
}

export async function getAiTaggingBatch(
  db: DB,
  batchId: string,
): Promise<ZAiTaggingBatch | null> {
  const row = await db.query.aiTaggingBatches.findFirst({
    where: eq(aiTaggingBatches.id, batchId),
  });
  return row ? mapBatch(row) : null;
}

export async function getOwnedAiTaggingBatch(
  db: DB,
  batchId: string,
  userId: string,
): Promise<ZAiTaggingBatch | null> {
  const row = await db.query.aiTaggingBatches.findFirst({
    where: and(
      eq(aiTaggingBatches.id, batchId),
      eq(aiTaggingBatches.userId, userId),
    ),
  });
  return row ? mapBatch(row) : null;
}

/**
 * Finds the batch tied to a queue job id. Queue retries reuse the same job id,
 * so all attempts of one tagging job converge on a single batch record.
 */
export async function findAiTaggingBatchByJobId(
  db: DB,
  jobId: string,
): Promise<ZAiTaggingBatch | null> {
  const row = await db.query.aiTaggingBatches.findFirst({
    where: eq(aiTaggingBatches.jobId, jobId),
    orderBy: [desc(aiTaggingBatches.createdAt)],
  });
  return row ? mapBatch(row) : null;
}

export async function findLatestAiTaggingBatchForBookmark(
  db: DB,
  bookmarkId: string,
): Promise<ZAiTaggingBatch | null> {
  const row = await db.query.aiTaggingBatches.findFirst({
    where: eq(aiTaggingBatches.bookmarkId, bookmarkId),
    orderBy: [desc(aiTaggingBatches.createdAt), desc(aiTaggingBatches.id)],
  });
  return row ? mapBatch(row) : null;
}

export async function markAiTaggingBatchRunning(
  db: DB,
  batchId: string,
  params: { jobId: string; attempt: number },
): Promise<void> {
  await db
    .update(aiTaggingBatches)
    .set({
      status: "running",
      jobId: params.jobId,
      attempt: params.attempt,
      startedAt: new Date(),
      // A fresh queue attempt clears the previous attempt's error.
      error: null,
    })
    .where(eq(aiTaggingBatches.id, batchId));
}

/** Records a failed queue attempt while leaving the batch open for retry. */
export async function recordAiTaggingBatchAttemptError(
  db: DB,
  batchId: string,
  error: unknown,
): Promise<void> {
  await db
    .update(aiTaggingBatches)
    .set({ error: truncateBatchError(error) })
    .where(eq(aiTaggingBatches.id, batchId));
}

export async function completeAiTaggingBatch(
  db: DB,
  batchId: string,
  params: {
    suggestedTags: string[];
    appliedTagIds: string[];
    totalTokens?: number;
    model?: string;
  },
): Promise<void> {
  await db
    .update(aiTaggingBatches)
    .set({
      status: "success",
      suggestedTags: params.suggestedTags,
      appliedTagIds: params.appliedTagIds,
      totalTokens: params.totalTokens ?? null,
      model: params.model ?? null,
      error: null,
      completedAt: new Date(),
    })
    .where(eq(aiTaggingBatches.id, batchId));
}

/** Marks a batch permanently failed (the queue exhausted its retries). */
export async function failAiTaggingBatch(
  db: DB,
  batchId: string,
  error: unknown,
): Promise<void> {
  await db
    .update(aiTaggingBatches)
    .set({
      status: "failed",
      error: truncateBatchError(error),
      completedAt: new Date(),
    })
    .where(eq(aiTaggingBatches.id, batchId));
}

export async function listAiTaggingBatches(
  db: DB,
  params: {
    userId: string;
    bookmarkId?: string;
    limit: number;
    cursor?: string;
  },
): Promise<{
  batches: ZAiTaggingBatchWithBookmark[];
  nextCursor: string | null;
}> {
  let cursorCreatedAt: Date | null = null;
  let cursorId: string | null = null;
  if (params.cursor) {
    const [cursorRow] = await db
      .select({
        createdAt: aiTaggingBatches.createdAt,
        id: aiTaggingBatches.id,
        userId: aiTaggingBatches.userId,
      })
      .from(aiTaggingBatches)
      .where(eq(aiTaggingBatches.id, params.cursor))
      .limit(1);
    if (cursorRow && cursorRow.userId === params.userId) {
      cursorCreatedAt = cursorRow.createdAt;
      cursorId = cursorRow.id;
    }
  }

  const conditions = [eq(aiTaggingBatches.userId, params.userId)];
  if (params.bookmarkId) {
    conditions.push(eq(aiTaggingBatches.bookmarkId, params.bookmarkId));
  }
  if (cursorCreatedAt && cursorId) {
    conditions.push(
      or(
        lt(aiTaggingBatches.createdAt, cursorCreatedAt),
        and(
          eq(aiTaggingBatches.createdAt, cursorCreatedAt),
          lt(aiTaggingBatches.id, cursorId),
        ),
      ),
    );
  }

  const rows = await db
    .select({
      batch: aiTaggingBatches,
      bookmarkTitle: bookmarks.title,
      linkUrl: bookmarkLinks.url,
    })
    .from(aiTaggingBatches)
    .leftJoin(bookmarks, eq(aiTaggingBatches.bookmarkId, bookmarks.id))
    .leftJoin(bookmarkLinks, eq(bookmarkLinks.id, bookmarks.id))
    .where(and(...conditions))
    .orderBy(desc(aiTaggingBatches.createdAt), desc(aiTaggingBatches.id))
    .limit(params.limit + 1);

  const hasMore = rows.length > params.limit;
  const page = rows.slice(0, params.limit);
  const batches: ZAiTaggingBatchWithBookmark[] = page.map(
    ({ batch, bookmarkTitle, linkUrl }) => ({
      ...mapBatch(batch),
      bookmark:
        bookmarkTitle !== null || linkUrl !== null
          ? {
              id: batch.bookmarkId,
              title: bookmarkTitle,
              url: linkUrl,
            }
          : null,
    }),
  );

  return {
    batches,
    nextCursor:
      hasMore && page.length > 0 ? page[page.length - 1].batch.id : null,
  };
}

export interface MergeAiTagSuggestionsResult {
  /** Tag ids linked as AI tags and attributed to this batch. */
  appliedTagIds: string[];
  /** Tag ids for which a new tagsOnBookmarks row was inserted. */
  attachedTagIds: string[];
  /** Suggested tags that collided with a human tag; the human row won. */
  humanProtectedTagIds: string[];
  /** Newly attached tags, for rule-engine tagAdded events. */
  tagAdded: { tagId: string }[];
}

/**
 * Merges one batch's suggestions into a bookmark's tags.
 *
 * Semantics (the batch-suggestion model):
 * - AI tags are never deleted or replaced: each batch adds its suggestions and
 *   re-attributes matching existing AI rows to this batch. Earlier batches'
 *   tags stay attached, so the bookmark's tag set is the union of all merged
 *   batches plus every human tag.
 * - Human-attached rows are never touched: a suggestion matching a manual tag
 *   leaves the row (and its attachedBy="human" source) exactly as-is.
 * - Every AI row written here carries the originating batch id so the bookmark
 *   detail and the AI settings history can both trace a tag to its batch.
 *
 * Runs in an immediate transaction because it reads before writing.
 */
export function mergeAiTagSuggestions(
  db: DB,
  params: {
    userId: string;
    bookmarkId: string;
    batchId: string;
    inferredTags: string[];
  },
): MergeAiTagSuggestionsResult {
  const { userId, bookmarkId, batchId, inferredTags } = params;
  const empty: MergeAiTagSuggestionsResult = {
    appliedTagIds: [],
    attachedTagIds: [],
    humanProtectedTagIds: [],
    tagAdded: [],
  };
  if (inferredTags.length === 0) {
    return empty;
  }

  return db.transaction(
    (tx) => {
      const normalizedSuggestions = inferredTags.map((originalTag) => ({
        originalTag,
        normalizedTag: normalizeTagKey(originalTag),
      }));
      const normalizedKeys = [
        ...new Set(normalizedSuggestions.map((t) => t.normalizedTag)),
      ];

      // Match existing tags of this user by the generated normalized name.
      const matchedTags = tx.query.bookmarkTags
        .findMany({
          where: and(
            eq(bookmarkTags.userId, userId),
            inArray(bookmarkTags.normalizedName, normalizedKeys),
          ),
        })
        .sync();

      const matchedByNormalized = new Map(
        matchedTags.map((tag) => [normalizeTagKey(tag.name), tag]),
      );

      // Create tags that did not exist yet (dedupe case/separator variants).
      const newTagNames: string[] = [];
      const seenNormalized = new Set<string>();
      for (const suggestion of normalizedSuggestions) {
        if (matchedByNormalized.has(suggestion.normalizedTag)) {
          continue;
        }
        if (seenNormalized.has(suggestion.normalizedTag)) {
          continue;
        }
        seenNormalized.add(suggestion.normalizedTag);
        newTagNames.push(suggestion.originalTag);
      }

      let newTags: { id: string; name: string }[] = [];
      if (newTagNames.length > 0) {
        newTags = tx
          .insert(bookmarkTags)
          .values(newTagNames.map((name) => ({ name, userId })))
          .onConflictDoNothing()
          .returning()
          .all()
          .map((tag) => ({ id: tag.id, name: tag.name }));

        // onConflictDoNothing().returning() can skip rows that hit the unique
        // (userId, name) constraint under a race; re-read the names to recover.
        if (newTags.length < newTagNames.length) {
          const existingByName = tx.query.bookmarkTags
            .findMany({
              where: and(
                eq(bookmarkTags.userId, userId),
                inArray(bookmarkTags.name, newTagNames),
              ),
            })
            .sync();
          const knownIds = new Set(newTags.map((tag) => tag.id));
          for (const tag of existingByName) {
            if (!knownIds.has(tag.id)) {
              newTags.push({ id: tag.id, name: tag.name });
              knownIds.add(tag.id);
            }
          }
        }
      }

      // Resolve every suggestion to one tag id (deduped).
      const resolvedTagIds = new Set<string>();
      for (const suggestion of normalizedSuggestions) {
        const matched = matchedByNormalized.get(suggestion.normalizedTag);
        if (matched) {
          resolvedTagIds.add(matched.id);
          continue;
        }
        const created = newTags.find(
          (tag) => normalizeTagKey(tag.name) === suggestion.normalizedTag,
        );
        if (created) {
          resolvedTagIds.add(created.id);
        }
      }

      const tagIds = [...resolvedTagIds];
      const existingLinks = tx.query.tagsOnBookmarks
        .findMany({
          where: and(
            eq(tagsOnBookmarks.bookmarkId, bookmarkId),
            inArray(tagsOnBookmarks.tagId, tagIds),
          ),
        })
        .sync();
      const linkByTagId = new Map(
        existingLinks.map((link) => [link.tagId, link]),
      );

      const toInsert: {
        tagId: string;
        bookmarkId: string;
        attachedBy: "ai";
        batchId: string;
      }[] = [];
      const toReattribute: string[] = [];
      const appliedTagIds: string[] = [];
      const attachedTagIds: string[] = [];
      const humanProtectedTagIds: string[] = [];
      const tagAdded: { tagId: string }[] = [];

      for (const tagId of tagIds) {
        const link = linkByTagId.get(tagId);
        if (!link) {
          toInsert.push({ tagId, bookmarkId, attachedBy: "ai", batchId });
          attachedTagIds.push(tagId);
          appliedTagIds.push(tagId);
          tagAdded.push({ tagId });
        } else if (link.attachedBy === "human") {
          // A manual tag is permanent: never flip it to AI or change its batch.
          humanProtectedTagIds.push(tagId);
        } else {
          // Existing AI tag from an earlier batch: keep it merged and point its
          // source at the newest batch that suggested it.
          appliedTagIds.push(tagId);
          if (link.batchId !== batchId) {
            toReattribute.push(tagId);
          }
        }
      }

      if (toInsert.length > 0) {
        tx.insert(tagsOnBookmarks)
          .values(toInsert)
          .onConflictDoNothing()
          .returning()
          .all();
      }

      for (const tagId of toReattribute) {
        tx.update(tagsOnBookmarks)
          .set({ batchId })
          .where(
            and(
              eq(tagsOnBookmarks.bookmarkId, bookmarkId),
              eq(tagsOnBookmarks.tagId, tagId),
              eq(tagsOnBookmarks.attachedBy, "ai"),
            ),
          )
          .run();
      }

      return {
        appliedTagIds,
        attachedTagIds,
        humanProtectedTagIds,
        tagAdded,
      };
    },
    { behavior: "immediate" },
  );
}
