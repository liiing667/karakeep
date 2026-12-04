import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { aiTaggingBatches, tagsOnBookmarks, users } from "@karakeep/db/schema";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import {
  completeAiTaggingBatch,
  createAiTaggingBatch,
  failAiTaggingBatch,
  markAiTaggingBatchRunning,
  mergeAiTagSuggestions,
} from "../models/aiTaggingBatch";
import type { CustomTestContext } from "../testUtils";
import { defaultBeforeEach } from "../testUtils";

const queueMocks = vi.hoisted(() => ({
  openAIEnqueue: vi.fn(async () => "job-1"),
  linkCrawlerEnqueue: vi.fn(async () => "job-2"),
  lowPriorityCrawlerEnqueue: vi.fn(async () => "job-3"),
  embeddingsEnqueue: vi.fn(async () => "job-4"),
  ruleEngineEnqueue: vi.fn(async () => "job-5"),
  searchIndexingEnqueue: vi.fn(async () => "job-6"),
  triggerSearchReindex: vi.fn(async () => undefined),
}));

vi.mock("@karakeep/shared-server", async (original) => {
  const mod = (await original()) as typeof import("@karakeep/shared-server");
  return {
    ...mod,
    OpenAIQueue: { enqueue: queueMocks.openAIEnqueue },
    LinkCrawlerQueue: { enqueue: queueMocks.linkCrawlerEnqueue },
    LowPriorityCrawlerQueue: {
      enqueue: queueMocks.lowPriorityCrawlerEnqueue,
    },
    EmbeddingsQueue: { enqueue: queueMocks.embeddingsEnqueue },
    RuleEngineQueue: { enqueue: queueMocks.ruleEngineEnqueue },
    SearchIndexingQueue: { enqueue: queueMocks.searchIndexingEnqueue },
    triggerSearchReindex: queueMocks.triggerSearchReindex,
  };
});

beforeEach<CustomTestContext>(defaultBeforeEach(true));
beforeEach(() => {
  vi.clearAllMocks();
});

async function seededUserId(db: CustomTestContext["db"], email: string) {
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));
  if (!user) {
    throw new Error(`seed user ${email} not found`);
  }
  return user.id;
}

describe("aiTagging router", () => {
  test<CustomTestContext>("retry with bookmarkId creates a pending manual batch and enqueues a tag job", async ({
    apiCallers,
    db,
  }) => {
    const userId = await seededUserId(db, "test1@test.com");
    const api = apiCallers[0].aiTagging;
    const bookmarksApi = apiCallers[0].bookmarks;
    const bookmark = await bookmarksApi.createBookmark({
      url: "https://example.com/ai-batch",
      type: BookmarkTypes.LINK,
    });

    const { batch } = await api.retry({ bookmarkId: bookmark.id });

    expect(batch).toMatchObject({
      userId,
      bookmarkId: bookmark.id,
      status: "pending",
      trigger: "manual",
      retryOfBatchId: null,
      suggestedTags: [],
      appliedTagIds: [],
    });

    expect(queueMocks.openAIEnqueue).toHaveBeenCalledTimes(1);
    expect(queueMocks.openAIEnqueue).toHaveBeenCalledWith(
      {
        bookmarkId: bookmark.id,
        type: "tag",
        batchId: batch.id,
        trigger: "manual",
        retryOfBatchId: undefined,
      },
      expect.objectContaining({ groupId: userId }),
    );

    const listed = await api.list({ bookmarkId: bookmark.id });
    expect(listed.batches).toHaveLength(1);
    expect(listed.batches[0]!.id).toEqual(batch.id);
    expect(listed.batches[0]!.bookmark?.id).toEqual(bookmark.id);

    const rows = await db
      .select()
      .from(aiTaggingBatches)
      .where(eq(aiTaggingBatches.id, batch.id));
    expect(rows).toHaveLength(1);
  });

  test<CustomTestContext>("retry with batchId chains a retry batch and is ownership-scoped", async ({
    apiCallers,
  }) => {
    const owner = apiCallers[0].aiTagging;
    const other = apiCallers[1].aiTagging;
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      url: "https://example.com/retry-chain",
      type: BookmarkTypes.LINK,
    });

    const first = await owner.retry({ bookmarkId: bookmark.id });
    const retry = await owner.retry({ batchId: first.batch.id });

    expect(retry.batch.trigger).toEqual("retry");
    expect(retry.batch.retryOfBatchId).toEqual(first.batch.id);
    expect(retry.batch.bookmarkId).toEqual(bookmark.id);
    expect(queueMocks.openAIEnqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({
        batchId: retry.batch.id,
        trigger: "retry",
        retryOfBatchId: first.batch.id,
      }),
      expect.any(Object),
    );

    await expect(other.retry({ batchId: first.batch.id })).rejects.toThrow(
      /not found/i,
    );

    const ownerList = await owner.list({});
    expect(ownerList.batches.map((b) => b.id)).toContain(retry.batch.id);

    const otherList = await other.list({});
    expect(otherList.batches).toHaveLength(0);
  });

  test<CustomTestContext>("reject requests without exactly one of batchId/bookmarkId", async ({
    apiCallers,
  }) => {
    const api = apiCallers[0].aiTagging;
    await expect(api.retry({})).rejects.toThrow();
    await expect(
      api.retry({ batchId: "x", bookmarkId: "y" }),
    ).rejects.toThrow();
  });
});

describe("mergeAiTagSuggestions batch semantics", () => {
  test<CustomTestContext>("merges batches additively, attributes tags to batches and never touches human tags", async ({
    apiCallers,
    db,
  }) => {
    const userId = await seededUserId(db, "test1@test.com");
    const bookmarksApi = apiCallers[0].bookmarks;
    const bookmark = await bookmarksApi.createBookmark({
      url: "https://example.com/merge",
      type: BookmarkTypes.LINK,
    });

    // A manual tag the user added before any AI retry.
    await bookmarksApi.updateTags({
      bookmarkId: bookmark.id,
      attach: [{ tagName: "Manual Keep", attachedBy: "human" }],
      detach: [],
    });

    // Batch 1 succeeds with two suggestions (one overlaps later batches).
    const batch1 = await createAiTaggingBatch(db, {
      userId,
      bookmarkId: bookmark.id,
      trigger: "auto",
    });
    await markAiTaggingBatchRunning(db, batch1.id, {
      jobId: "job-1",
      attempt: 1,
    });
    const merge1 = mergeAiTagSuggestions(db, {
      userId,
      bookmarkId: bookmark.id,
      batchId: batch1.id,
      inferredTags: ["ai-alpha", "shared-topic"],
    });
    await completeAiTaggingBatch(db, batch1.id, {
      suggestedTags: ["ai-alpha", "shared-topic"],
      appliedTagIds: merge1.appliedTagIds,
      totalTokens: 10,
      model: "test-model",
    });

    // Batch 2 fails (timeout) and never merges anything.
    const batch2 = await createAiTaggingBatch(db, {
      userId,
      bookmarkId: bookmark.id,
      trigger: "retry",
      retryOfBatchId: batch1.id,
    });
    await markAiTaggingBatchRunning(db, batch2.id, {
      jobId: "job-2",
      attempt: 1,
    });
    await failAiTaggingBatch(db, batch2.id, new Error("job timed out"));

    // Batch 3 is the user's retry of the failed batch; it suggests a new tag,
    // the overlapping topic, and a name that collides with the manual tag.
    const batch3 = await createAiTaggingBatch(db, {
      userId,
      bookmarkId: bookmark.id,
      trigger: "retry",
      retryOfBatchId: batch2.id,
    });
    const merge3 = mergeAiTagSuggestions(db, {
      userId,
      bookmarkId: bookmark.id,
      batchId: batch3.id,
      inferredTags: ["ai-beta", "shared-topic", "manual-keep"],
    });
    await completeAiTaggingBatch(db, batch3.id, {
      suggestedTags: ["ai-beta", "shared-topic", "manual-keep"],
      appliedTagIds: merge3.appliedTagIds,
    });

    const b = await bookmarksApi.getBookmark({ bookmarkId: bookmark.id });
    const byName = new Map(b.tags.map((tag) => [tag.name.toLowerCase(), tag]));

    // Manual tag survives every batch and stays human, with no batch source.
    const manual = byName.get("manual keep");
    expect(manual).toBeDefined();
    expect(manual!.attachedBy).toEqual("human");
    expect(manual!.batchId ?? null).toBeNull();

    // Batch 1's tags are still there (merge, not overwrite).
    const alpha = byName.get("ai-alpha");
    expect(alpha).toBeDefined();
    expect(alpha!.attachedBy).toEqual("ai");
    expect(alpha!.batchId).toEqual(batch1.id);

    // The failed batch contributed nothing.
    expect(byName.has("ai-two")).toBe(false);

    // Batch 3's new tag is attached and attributed to batch 3.
    const beta = byName.get("ai-beta");
    expect(beta).toBeDefined();
    expect(beta!.attachedBy).toEqual("ai");
    expect(beta!.batchId).toEqual(batch3.id);

    // The overlapping tag is re-attributed to the newest batch that suggested it.
    const shared = byName.get("shared-topic");
    expect(shared).toBeDefined();
    expect(shared!.batchId).toEqual(batch3.id);

    // The manual-collision suggestion was protected: merge reports it human.
    expect(merge3.humanProtectedTagIds).toContain(manual!.id);
    expect(merge3.appliedTagIds).not.toContain(manual!.id);

    // Exactly four tag links: manual + alpha + shared + beta (no deleted AI rows).
    const links = await db
      .select()
      .from(tagsOnBookmarks)
      .where(eq(tagsOnBookmarks.bookmarkId, bookmark.id));
    expect(links).toHaveLength(4);
    expect(links.filter((l) => l.attachedBy === "human")).toHaveLength(1);

    // The batch history API agrees with the bookmark state.
    const history = await apiCallers[0].aiTagging.list({
      bookmarkId: bookmark.id,
      limit: 20,
    });
    const statuses = new Map(history.batches.map((x) => [x.id, x.status]));
    expect(statuses.get(batch1.id)).toEqual("success");
    expect(statuses.get(batch2.id)).toEqual("failed");
    expect(statuses.get(batch3.id)).toEqual("success");
    const failed = history.batches.find((x) => x.id === batch2.id)!;
    expect(failed.error).toMatch(/timed out/);
    const latestSuccess = history.batches.find((x) => x.id === batch3.id)!;
    expect(latestSuccess.suggestedTags).toEqual([
      "ai-beta",
      "shared-topic",
      "manual-keep",
    ]);
  });

  test<CustomTestContext>("empty suggestions merge to a no-op", async ({
    apiCallers,
    db,
  }) => {
    const userId = await seededUserId(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      url: "https://example.com/empty",
      type: BookmarkTypes.LINK,
    });
    const batch = await createAiTaggingBatch(db, {
      userId,
      bookmarkId: bookmark.id,
      trigger: "auto",
    });
    const result = mergeAiTagSuggestions(db, {
      userId,
      bookmarkId: bookmark.id,
      batchId: batch.id,
      inferredTags: [],
    });
    expect(result).toEqual({
      appliedTagIds: [],
      attachedTagIds: [],
      humanProtectedTagIds: [],
      tagAdded: [],
    });
  });
});
