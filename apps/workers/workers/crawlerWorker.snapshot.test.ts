// End-to-end-ish coverage of the two snapshot guarantees in crawlerWorker:
//  1. An incomplete crawl (blocked/challenge page or no readable content)
//     fails the job without touching the bookmark's previous generation
//     (content, banner and other assets stay in place).
//  2. A job from an older crawl generation is skipped and can never publish
//     over a newer generation's snapshot.
//
// The database is the real in-memory SQLite; the Crawler and asset store are
// mocked so the test stays hermetic.

import { beforeEach, describe, expect, it, vi } from "vitest";

// Node 24 (the production runtime) ships DisposableStack globally; the local
// Node 22 test runtime doesn't. Provide the small surface crawlerWorker uses.
if (
  typeof (globalThis as { DisposableStack?: unknown }).DisposableStack ===
  "undefined"
) {
  class DisposableStackPolyfill {
    #disposables: (() => void)[] = [];
    defer(onDispose: () => void) {
      this.#disposables.push(onDispose);
    }
    move() {
      const moved = new DisposableStackPolyfill();
      moved.#disposables = this.#disposables;
      this.#disposables = [];
      return moved;
    }
    dispose() {
      const pending = this.#disposables.reverse();
      this.#disposables = [];
      for (const d of pending) {
        d();
      }
    }
    [Symbol.dispose]() {
      this.dispose();
    }
  }
  (globalThis as { DisposableStack?: unknown }).DisposableStack =
    DisposableStackPolyfill;
}

const mocks = await vi.hoisted(async () => {
  const { getInMemoryDB } = await import("@karakeep/db/drizzle");
  return {
    db: getInMemoryDB(true),
    fetchPage: vi.fn(),
    getContentTypeAndMetadata: vi.fn(),
    saveAsset: vi.fn(),
    saveAssetFromFile: vi.fn(),
    silentDeleteAsset: vi.fn(),
    readAsset: vi.fn(),
  };
});

vi.mock("@karakeep/db", async (original) => ({
  ...(await original<typeof import("@karakeep/db")>()),
  db: mocks.db,
}));

vi.mock("@karakeep/shared/config", () => ({
  default: {
    sandbox: { url: null },
    prometheus: { enabled: false },
    proxy: { httpProxy: undefined, httpsProxy: undefined },
    crawler: {
      numWorkers: 1,
      jobTimeoutSecs: 60,
      downloadBannerImage: false,
      htmlContentSizeThreshold: 50_000,
      fullPageArchive: false,
      domainRatelimiting: null,
      browserWebUrl: null,
      browserWebSocketUrl: null,
    },
    maxAssetSizeMb: 10,
    embedding: { enableAutoIndexing: false },
  },
}));

vi.mock("./crawler/localCrawler", () => ({
  localCrawler: {
    init: vi.fn().mockResolvedValue(undefined),
    fetchPage: mocks.fetchPage,
    getContentTypeAndMetadata: mocks.getContentTypeAndMetadata,
    fetchAsset: vi.fn(),
    archivePage: vi.fn(),
  },
}));

vi.mock("@karakeep/shared-server", async (original) => ({
  ...(await original<typeof import("@karakeep/shared-server")>()),
  saveAsset: mocks.saveAsset,
  saveAssetFromFile: mocks.saveAssetFromFile,
  silentDeleteAsset: mocks.silentDeleteAsset,
  readAsset: mocks.readAsset,
  triggerSearchReindex: vi.fn(),
  EmbeddingsQueue: { enqueue: vi.fn() },
  OpenAIQueue: { enqueue: vi.fn() },
  VideoWorkerQueue: { enqueue: vi.fn() },
  AssetPreprocessingQueue: { enqueue: vi.fn() },
  QuotaService: {
    checkStorageQuota: vi
      .fn()
      .mockResolvedValue({ userId: "user1", approvedSize: 1_000_000 }),
  },
}));

vi.mock("@karakeep/trpc/models/webhooks.service", () => ({
  WebhooksService: class {
    triggerWebhook() {
      return Promise.resolve();
    }
  },
}));

import { eq } from "drizzle-orm";

import {
  assets,
  AssetTypes,
  bookmarkLinks,
  bookmarks,
  users,
} from "@karakeep/db/schema";
import type { ZCrawlLinkRequest } from "@karakeep/shared-server";
import type { DequeuedJob } from "@karakeep/shared/queueing";

import {
  handleCrawlComplete,
  handleCrawlError,
  runCrawler,
  StaleCrawlGenerationError,
} from "./crawlerWorker";

const db = mocks.db;

function buildJob(
  data: ZCrawlLinkRequest,
  runNumber = 0,
): DequeuedJob<ZCrawlLinkRequest> {
  return {
    id: "job-1",
    data,
    priority: 0,
    runNumber,
    abortSignal: new AbortController().signal,
  };
}

function fetchedPage(overrides: {
  statusCode?: number;
  htmlContent?: string;
  title?: string;
  readable?: string | null;
}) {
  const {
    statusCode = 200,
    htmlContent = "<html><body><p>rendered</p></body></html>",
    title = "Rendered title",
    readable = "<p>Real article body</p>",
  } = overrides;
  return {
    htmlContent,
    screenshot: undefined,
    pdf: undefined,
    statusCode,
    url: "https://example.com/article",
    parsed: Promise.resolve({
      metadata: {
        title,
        description: null,
        image: null,
        logo: null,
        author: null,
        publisher: null,
        datePublished: null,
        dateModified: null,
      },
      readableContent: readable === null ? null : { content: readable },
      readerViewAssessment: null,
    }),
  };
}

async function seedBookmark(generation: number) {
  await db.insert(users).values({ id: "user1", name: "u", email: "u@x.com" });
  const [bm] = await db
    .insert(bookmarks)
    .values({ userId: "user1", type: "link" } as typeof bookmarks.$inferInsert)
    .returning();
  const bookmarkId = bm!.id;
  await db.insert(bookmarkLinks).values({
    id: bookmarkId,
    url: "https://example.com/article",
    title: "Previous title",
    description: "Previous description",
    htmlContent: "<p>previous generation body</p>",
    crawlStatus: "success",
    crawlGeneration: generation,
  });
  // A banner from the previous generation that must survive a failed crawl.
  await db.insert(assets).values({
    id: "old-banner",
    userId: "user1",
    bookmarkId,
    assetType: AssetTypes.LINK_BANNER_IMAGE,
    contentType: "image/webp",
    size: 10,
  });
  return bookmarkId;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await db.delete(assets);
  await db.delete(bookmarkLinks);
  await db.delete(bookmarks);
  await db.delete(users);
  mocks.getContentTypeAndMetadata.mockResolvedValue({
    contentType: "text/html",
    metadata: Promise.resolve(null),
  });
});

describe("crawler snapshot guarantees", () => {
  it("keeps the previous generation when the new render has no readable content", async () => {
    const bookmarkId = await seedBookmark(1);
    mocks.fetchPage.mockResolvedValue(
      fetchedPage({
        statusCode: 200,
        title: "Empty shell",
        htmlContent: "<html><body></body></html>",
        readable: null,
      }),
    );

    await expect(
      runCrawler(
        buildJob({ bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest),
        0,
      ),
    ).rejects.toThrow(/Incomplete snapshot/);

    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    // Previous snapshot untouched.
    expect(link?.htmlContent).toBe("<p>previous generation body</p>");
    expect(link?.title).toBe("Previous title");
    expect(link?.crawlStatus).toBe("success");
    // The old banner is still linked; nothing was deleted.
    const banner = await db.query.assets.findFirst({
      where: eq(assets.id, "old-banner"),
    });
    expect(banner).not.toBeNull();
    // The failed attempt's own (uncommitted) assets may be cleaned up, but
    // never the previous generation's banner.
    expect(mocks.silentDeleteAsset).not.toHaveBeenCalledWith(
      "user1",
      "old-banner",
    );
    expect(mocks.saveAsset).not.toHaveBeenCalled();
  });

  it("keeps the previous generation when the render is a challenge page", async () => {
    const bookmarkId = await seedBookmark(1);
    mocks.fetchPage.mockResolvedValue(
      fetchedPage({
        statusCode: 200,
        title: "Just a moment...",
        htmlContent:
          "<html><body><script>cf_chl_opt={}</script>Verifying you are human</body></html>",
        readable: "<p>Verifying you are human</p>",
      }),
    );

    await expect(
      runCrawler(
        buildJob({ bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest),
        0,
      ),
    ).rejects.toThrow(/Incomplete snapshot/);

    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(link?.htmlContent).toBe("<p>previous generation body</p>");
    expect(link?.crawlStatus).toBe("success");
  });

  it("publishes a complete snapshot and replaces the previous generation", async () => {
    const bookmarkId = await seedBookmark(1);
    mocks.fetchPage.mockResolvedValue(
      fetchedPage({
        statusCode: 200,
        title: "New title",
        readable: "<p>brand new article body</p>",
      }),
    );

    await runCrawler(
      buildJob({ bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest),
      0,
    );

    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(link?.title).toBe("New title");
    expect(link?.htmlContent).toContain("brand new article body");
    expect(link?.crawledAt).not.toBeNull();
  });

  it("keeps the full previous snapshot (content + banner) when a recrawl fails", async () => {
    // Generation 1: a fully successful crawl establishes the snapshot.
    const bookmarkId = await seedBookmark(1);
    mocks.fetchPage.mockResolvedValue(
      fetchedPage({
        statusCode: 200,
        title: "Good article",
        readable: "<p>good article body</p>",
      }),
    );
    await runCrawler(
      buildJob({ bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest),
      0,
    );
    await handleCrawlComplete(
      buildJob({
        bookmarkId,
        crawlGeneration: 1,
      } as ZCrawlLinkRequest),
    );

    // User retries (recrawl): the bookmark moves to generation 2. The new
    // render comes back as a bot challenge with no usable article.
    await db
      .update(bookmarkLinks)
      .set({ crawlGeneration: 2, crawlStatus: "pending" })
      .where(eq(bookmarkLinks.id, bookmarkId));
    mocks.fetchPage.mockResolvedValue(
      fetchedPage({
        statusCode: 200,
        title: "Just a moment...",
        htmlContent:
          "<html><body><script>cf_chl_opt={}</script>Verifying</body></html>",
        readable: "<p>Verifying you are human</p>",
      }),
    );
    await expect(
      runCrawler(
        buildJob({ bookmarkId, crawlGeneration: 2 } as ZCrawlLinkRequest),
        0,
      ),
    ).rejects.toThrow(/Incomplete snapshot/);
    await handleCrawlError({
      id: "job-fail",
      data: { bookmarkId, crawlGeneration: 2 } as ZCrawlLinkRequest,
      priority: 0,
      runNumber: 5,
      numRetriesLeft: 0,
      error: new Error("Incomplete snapshot rejected"),
    });

    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    // The bookmark reports the failure (so the UI can offer recovery) ...
    expect(link?.crawlStatus).toBe("failure");
    // ... while the previous generation's content stays readable.
    expect(link?.htmlContent).toContain("good article body");
    expect(link?.title).toBe("Good article");
    // ... and its banner asset is still linked and present.
    const banner = await db.query.assets.findFirst({
      where: eq(assets.id, "old-banner"),
    });
    expect(banner).not.toBeNull();
  });

  it("skips a job whose crawl generation is stale without publishing", async () => {
    const bookmarkId = await seedBookmark(2);
    mocks.fetchPage.mockResolvedValue(fetchedPage({}));

    const result = await runCrawler(
      // Job was enqueued for generation 1; the bookmark is now on 2.
      buildJob({ bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest),
      0,
    );

    expect(result).toEqual({ status: "completed" });
    // The crawler was never even called for the stale job.
    expect(mocks.fetchPage).not.toHaveBeenCalled();
    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(link?.htmlContent).toBe("<p>previous generation body</p>");
    expect(link?.title).toBe("Previous title");
  });

  it("marks the current generation failed when its last retry errors", async () => {
    const bookmarkId = await seedBookmark(1);
    await handleCrawlError({
      id: "job-x",
      data: { bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest,
      priority: 0,
      runNumber: 5,
      numRetriesLeft: 0,
      error: new Error("Incomplete snapshot rejected"),
    });
    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(link?.crawlStatus).toBe("failure");
    // The previous snapshot's content remains in place for recovery.
    expect(link?.htmlContent).toBe("<p>previous generation body</p>");
  });

  it("does not fail the bookmark when an older generation's job errors", async () => {
    const bookmarkId = await seedBookmark(2);
    await handleCrawlError({
      id: "job-old",
      data: { bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest,
      priority: 0,
      runNumber: 5,
      numRetriesLeft: 0,
      error: new StaleCrawlGenerationError(bookmarkId, 1, 2),
    });
    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    // The newer generation keeps its state; the stale job cannot flip it.
    expect(link?.crawlStatus).toBe("success");
  });

  it("only marks success for the generation that still matches", async () => {
    const bookmarkId = await seedBookmark(2);
    await handleCrawlComplete({
      id: "job-old",
      data: { bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest,
      priority: 0,
      runNumber: 0,
      abortSignal: new AbortController().signal,
    });
    const link = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(link?.crawlStatus).toBe("success");

    // Simulate the newer generation being pending; an old job completing must
    // not move it back to success.
    await db
      .update(bookmarkLinks)
      .set({ crawlStatus: "pending" })
      .where(eq(bookmarkLinks.id, bookmarkId));
    await handleCrawlComplete({
      id: "job-old-2",
      data: { bookmarkId, crawlGeneration: 1 } as ZCrawlLinkRequest,
      priority: 0,
      runNumber: 0,
      abortSignal: new AbortController().signal,
    });
    const stillPending = await db.query.bookmarkLinks.findFirst({
      where: eq(bookmarkLinks.id, bookmarkId),
    });
    expect(stillPending?.crawlStatus).toBe("pending");
  });
});
