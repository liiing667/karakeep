import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import { bookmarks } from "@karakeep/db/schema";
import { OpenAIQueue, QueuePriority } from "@karakeep/shared-server";
import {
  zAiTaggingBatchesListRequestSchema,
  zAiTaggingBatchesListResponseSchema,
  zAiTaggingRetryRequestSchema,
  zAiTaggingRetryResponseSchema,
} from "@karakeep/shared/types/aiTagging";

import { createScopedAuthedProcedure, router } from "../index";
import {
  createAiTaggingBatch,
  getOwnedAiTaggingBatch,
  listAiTaggingBatches,
} from "../models/aiTaggingBatch";

const aiTaggingProcedure = createScopedAuthedProcedure("bookmarks");

export const aiTaggingAppRouter = router({
  /**
   * Lists the user's AI tagging batches (newest first), optionally scoped to a
   * single bookmark. Every row carries its status, the model's suggestions and
   * the tags actually merged, so the AI settings page and the bookmark detail
   * can show the same source-of-truth history.
   */
  list: aiTaggingProcedure
    .input(zAiTaggingBatchesListRequestSchema)
    .output(zAiTaggingBatchesListResponseSchema)
    .query(async ({ ctx, input }) => {
      // Batch rows are always filtered by the authenticated user, so a
      // bookmarkId belonging to someone else simply yields an empty page.
      return await listAiTaggingBatches(ctx.db, {
        userId: ctx.user.id,
        bookmarkId: input.bookmarkId,
        limit: input.limit,
        cursor: input.cursor,
      });
    }),

  /**
   * Starts a new tagging batch. With `batchId` it retries that batch (the new
   * batch is linked via retryOfBatchId and the job carries trigger="retry");
   * with `bookmarkId` it starts a fresh manual re-tag. The batch row is created
   * up front as "pending" so the UI can track it before the worker picks it up.
   */
  retry: aiTaggingProcedure
    .input(zAiTaggingRetryRequestSchema)
    .output(zAiTaggingRetryResponseSchema)
    .mutation(async ({ ctx, input }) => {
      let bookmarkId: string;
      let trigger: "manual" | "retry";
      let retryOfBatchId: string | null = null;

      if (input.batchId) {
        const batch = await getOwnedAiTaggingBatch(
          ctx.db,
          input.batchId,
          ctx.user.id,
        );
        if (!batch) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "AI tagging batch not found",
          });
        }
        bookmarkId = batch.bookmarkId;
        trigger = "retry";
        retryOfBatchId = batch.id;
      } else {
        bookmarkId = input.bookmarkId!;
        const bookmark = await ctx.db.query.bookmarks.findFirst({
          where: and(
            eq(bookmarks.id, bookmarkId),
            eq(bookmarks.userId, ctx.user.id),
          ),
          columns: { id: true },
        });
        if (!bookmark) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Bookmark not found",
          });
        }
        trigger = "manual";
      }

      const batch = await createAiTaggingBatch(ctx.db, {
        userId: ctx.user.id,
        bookmarkId,
        trigger,
        retryOfBatchId,
        status: "pending",
      });

      await OpenAIQueue.enqueue(
        {
          bookmarkId,
          type: "tag",
          batchId: batch.id,
          trigger,
          retryOfBatchId: retryOfBatchId ?? undefined,
        },
        {
          priority: QueuePriority.Default,
          groupId: ctx.user.id,
        },
      );

      return { batch };
    }),
});
