import { z } from "zod";

export const zAiTaggingBatchStatusSchema = z.enum([
  "pending",
  "running",
  "success",
  "failed",
]);
export type ZAiTaggingBatchStatus = z.infer<zAiTaggingBatchStatusSchema>;

export const zAiTaggingBatchTriggerSchema = z.enum(["auto", "manual", "retry"]);
export type ZAiTaggingBatchTrigger = z.infer<zAiTaggingBatchTriggerSchema>;

/**
 * A single AI tagging run (one model invocation / one explicit retry step).
 * `suggestedTags` are the raw tag names the model returned; `appliedTagIds`
 * are the tag rows that were merged onto the bookmark as AI tags.
 */
export const zAiTaggingBatchSchema = z.object({
  id: z.string(),
  userId: z.string(),
  bookmarkId: z.string(),
  status: zAiTaggingBatchStatusSchema,
  trigger: zAiTaggingBatchTriggerSchema,
  attempt: z.number().int(),
  retryOfBatchId: z.string().nullable(),
  suggestedTags: z.array(z.string()),
  appliedTagIds: z.array(z.string()),
  error: z.string().nullable(),
  totalTokens: z.number().int().nullable(),
  model: z.string().nullable(),
  jobId: z.string().nullable(),
  createdAt: z.date(),
  startedAt: z.date().nullable(),
  completedAt: z.date().nullable(),
});
export type ZAiTaggingBatch = z.infer<zAiTaggingBatchSchema>;

/** Batch row joined with the bookmark it belongs to, for the settings page. */
export const zAiTaggingBatchWithBookmarkSchema = zAiTaggingBatchSchema.extend({
  bookmark: z
    .object({
      id: z.string(),
      title: z.string().nullable(),
      url: z.string().nullable(),
    })
    .nullable(),
});
export type ZAiTaggingBatchWithBookmark =
  z.infer<zAiTaggingBatchWithBookmarkSchema>;

export const zAiTaggingBatchesListRequestSchema = z.object({
  // When omitted, list the user's most recent batches across all bookmarks.
  bookmarkId: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(20),
  // Keyset cursor: the id of the last batch of the previous page.
  cursor: z.string().optional(),
});
export type ZAiTaggingBatchesListRequest =
  z.infer<zAiTaggingBatchesListRequestSchema>;

export const zAiTaggingBatchesListResponseSchema = z.object({
  batches: z.array(zAiTaggingBatchWithBookmarkSchema),
  nextCursor: z.string().nullable(),
});
export type ZAiTaggingBatchesListResponse =
  z.infer<zAiTaggingBatchesListResponseSchema>;

/**
 * Retry a previous batch, or start a fresh manual tagging run for a bookmark.
 * Exactly one of `batchId` / `bookmarkId` must be provided.
 */
export const zAiTaggingRetryRequestSchema = z
  .object({
    batchId: z.string().optional(),
    bookmarkId: z.string().optional(),
  })
  .refine((v) => Boolean(v.batchId) !== Boolean(v.bookmarkId), {
    message: "Provide exactly one of batchId or bookmarkId",
  });
export type ZAiTaggingRetryRequest = z.infer<zAiTaggingRetryRequestSchema>;

export const zAiTaggingRetryResponseSchema = z.object({
  batch: zAiTaggingBatchSchema,
});
export type ZAiTaggingRetryResponse = z.infer<zAiTaggingRetryResponseSchema>;
