import { beforeEach, describe, expect, it, vi } from "vitest";

import { getHighlightContext } from "@karakeep/shared/utils/highlight-anchoring";
import { htmlToTextContent } from "@karakeep/shared/utils/htmlText";

import { linkBookmark } from "./testing/bookmarks";

const state = vi.hoisted(() => ({
  storages: new Map<string, unknown>(),
  created: [] as {
    bookmarkId: string;
    startOffset: number;
    endOffset: number;
    color: string;
    text: string | null;
    prefix: string | null | undefined;
    suffix: string | null | undefined;
    note: string | null;
  }[],
  updated: [] as {
    highlightId: string;
    color?: string;
    note?: string | null;
  }[],
  deleted: [] as string[],
  bookmarkHtml: "",
  signedInKey: "key" as string | undefined,
}));

vi.mock("react-native-mmkv", async () => {
  const { createFakeMMKV } = await import("./testing/fakeMmkv");
  return {
    createMMKV: ({ id }: { id: string }) => {
      let storage = state.storages.get(id) as
        | ReturnType<typeof createFakeMMKV>
        | undefined;
      if (!storage) {
        storage = createFakeMMKV();
        state.storages.set(id, storage);
      }
      return storage;
    },
    useMMKVString: vi.fn(),
  };
});

vi.mock("./settings", () => ({
  useSettings: {
    getState: () => ({
      settings: { settings: { apiKey: state.signedInKey } },
    }),
  },
}));

vi.mock("./pendingLinks", () => ({
  isUnreachableError: (error: unknown) =>
    !(
      typeof error === "object" &&
      error !== null &&
      "data" in error &&
      typeof error.data === "object" &&
      error.data !== null &&
      "code" in error.data
    ),
}));

vi.mock("./offlineLibrary", () => ({
  getOfflineLibraryScope: (settings: { address: string; apiKeyId?: string }) =>
    `${settings.address}|${settings.apiKeyId ?? "anon"}`,
  getOfflineLibraryItems: () => [],
  saveOfflineArticle: () => undefined,
  OFFLINE_LIBRARY_SCHEMA_VERSION: 3,
}));

vi.mock("@karakeep/shared-react/providers/trpc-provider", () => ({
  getTRPCClient: () => ({
    bookmarks: {
      getBookmark: {
        query: async () =>
          linkBookmark("b", { htmlContent: state.bookmarkHtml }),
      },
    },
    highlights: {
      create: {
        mutate: async (input: (typeof state.created)[number]) => {
          state.created.push(input);
          return { ...input, id: `server-${state.created.length}` };
        },
      },
      update: {
        mutate: async (input: (typeof state.updated)[number]) => {
          state.updated.push(input);
          return input;
        },
      },
      delete: {
        mutate: async ({ highlightId }: { highlightId: string }) => {
          state.deleted.push(highlightId);
          return { id: highlightId };
        },
      },
    },
  }),
}));

const {
  createOfflineHighlight,
  deleteOfflineHighlight,
  flushPendingHighlights,
  getAllOfflineHighlightRecords,
  getOfflineHighlightRecords,
  getOfflineHighlights,
  getPendingHighlightCount,
  mergeHighlights,
  updateOfflineHighlight,
} = await import("./offlineHighlights");

const settings = {
  address: "https://keep.example.com",
  apiKey: "key",
  apiKeyId: "key-id",
} as Parameters<typeof flushPendingHighlights>[0];
const scope = "https://keep.example.com|key-id";

const OLD_HTML = "<p>Intro. Old first paragraph.</p><p>Target quote here.</p>";
const NEW_HTML =
  "<p>Brand new intro.</p>" +
  "<p>Intro. Old first paragraph.</p><p>Target quote here.</p>";
const OLD_TEXT = htmlToTextContent(OLD_HTML);
const QUOTE = "Target quote here.";

function createTargetHighlight() {
  const startOffset = OLD_TEXT.indexOf(QUOTE);
  const endOffset = startOffset + QUOTE.length;
  return createOfflineHighlight(scope, {
    bookmarkId: "b",
    startOffset,
    endOffset,
    color: "yellow",
    text: QUOTE,
    ...getHighlightContext(OLD_TEXT, startOffset, endOffset),
    note: null,
    articleVersion: 1,
  });
}

beforeEach(() => {
  for (const storage of state.storages.values()) {
    (storage as { clearAll: () => void }).clearAll();
  }
  state.created = [];
  state.updated = [];
  state.deleted = [];
  state.bookmarkHtml = OLD_HTML;
  state.signedInKey = "key";
});

describe("offline highlights", () => {
  it("keeps a new highlight on the device before the server is reachable", () => {
    const record = createTargetHighlight();

    expect(getOfflineHighlights(scope, "b")).toEqual([
      expect.objectContaining({
        localId: record.localId,
        serverId: null,
        text: QUOTE,
        syncState: "pending-create",
      }),
    ]);
    expect(getPendingHighlightCount(scope)).toBe(1);
    expect(getAllOfflineHighlightRecords(scope)).toHaveLength(1);
    expect(state.created).toEqual([]);
  });

  it("re-anchors the queued quote against the article's new version", async () => {
    createTargetHighlight();
    state.bookmarkHtml = NEW_HTML;

    await expect(flushPendingHighlights(settings)).resolves.toBe(1);

    const newStart = htmlToTextContent(NEW_HTML).indexOf(QUOTE);
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({
      bookmarkId: "b",
      startOffset: newStart,
      endOffset: newStart + QUOTE.length,
      text: QUOTE,
    });
    expect(getOfflineHighlights(scope, "b")[0]).toMatchObject({
      serverId: "server-1",
      startOffset: newStart,
      endOffset: newStart + QUOTE.length,
      syncState: "synced",
    });
    expect(getPendingHighlightCount(scope)).toBe(0);
  });

  it("creates once with the latest colour and note", async () => {
    const record = createTargetHighlight();
    updateOfflineHighlight(scope, {
      id: record.localId,
      bookmarkId: "b",
      startOffset: record.startOffset,
      endOffset: record.endOffset,
      color: "red",
      text: QUOTE,
      prefix: record.prefix,
      suffix: record.suffix,
      note: "Keep this",
    });

    await flushPendingHighlights(settings);

    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({
      color: "red",
      note: "Keep this",
    });
  });

  it("deletes a highlight that never reached the server locally", () => {
    const record = createTargetHighlight();
    deleteOfflineHighlight(scope, "b", record.localId);

    expect(getOfflineHighlights(scope, "b")).toEqual([]);
    expect(getPendingHighlightCount(scope)).toBe(0);
    expect(state.deleted).toEqual([]);
  });

  it("overlays pending writes and hides deleted server highlights", () => {
    const server = [
      {
        id: "server-1",
        bookmarkId: "b",
        startOffset: 3,
        endOffset: 8,
        color: "yellow" as const,
        text: "quote",
        prefix: null,
        suffix: null,
        note: null,
        userId: "user",
        createdAt: new Date(),
      },
    ];
    const record = createTargetHighlight();
    const merged = mergeHighlights(server, [record]);
    expect(merged.map((highlight) => highlight.id)).toEqual([
      "server-1",
      record.localId,
    ]);

    deleteOfflineHighlight(scope, "b", "server-1");
    expect(
      mergeHighlights(server, getOfflineHighlightRecords(scope, "b")).map(
        (highlight) => highlight.id,
      ),
    ).toEqual([record.localId]);
    expect(
      mergeHighlights(server, getOfflineHighlightRecords(scope, "b")).some(
        (highlight) => highlight.id === "server-1",
      ),
    ).toBe(false);
  });

  it("queues a server delete and a later app start still sees it", async () => {
    state.created = [];
    createTargetHighlight();
    await flushPendingHighlights(settings);
    const serverId = getOfflineHighlights(scope, "b")[0].serverId;
    if (!serverId) {
      throw new Error("highlight was not created");
    }

    deleteOfflineHighlight(scope, "b", serverId);
    expect(getOfflineHighlights(scope, "b")).toEqual([]);

    vi.resetModules();
    const restarted = await import("./offlineHighlights");
    expect(restarted.getOfflineHighlights(scope, "b")).toEqual([]);
    expect(restarted.getPendingHighlightCount(scope)).toBe(1);
    await expect(restarted.flushPendingHighlights(settings)).resolves.toBe(1);
    expect(state.deleted).toEqual([serverId]);
  });

  it("uses the server row after a synced local record is restored", async () => {
    createTargetHighlight();
    await flushPendingHighlights(settings);
    const synced = getOfflineHighlightRecords(scope, "b")[0];
    if (!synced.serverId) {
      throw new Error("highlight was not synced");
    }

    vi.resetModules();
    const restarted = await import("./offlineHighlights");
    const serverHighlight = {
      id: synced.serverId,
      bookmarkId: "b",
      startOffset: synced.startOffset,
      endOffset: synced.endOffset,
      color: synced.color,
      text: synced.text,
      prefix: synced.prefix,
      suffix: synced.suffix,
      note: synced.note,
      userId: "user",
      createdAt: new Date(),
    };

    expect(
      restarted
        .mergeHighlights(
          [serverHighlight],
          restarted.getOfflineHighlightRecords(scope, "b"),
        )
        .map((highlight) => highlight.id),
    ).toEqual([synced.serverId]);
    expect(restarted.getPendingHighlightCount(scope)).toBe(0);
  });
});
