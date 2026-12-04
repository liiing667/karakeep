import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  storages: new Map<string, unknown>(),
  sent: [] as {
    bookmarkId: string;
    readingProgressOffset: number;
    readingProgressAnchor: string;
    readingProgressPercent: number;
  }[],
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
}));

vi.mock("@karakeep/shared-react/providers/trpc-provider", () => ({
  getTRPCClient: () => ({
    bookmarks: {
      updateReadingProgress: {
        mutate: async (input: (typeof state.sent)[number]) => {
          state.sent.push(input);
          return input;
        },
      },
    },
  }),
}));

const {
  flushPendingReadingProgress,
  getOfflineReadingProgress,
  getPendingReadingProgressCount,
  saveOfflineReadingProgress,
} = await import("./offlineReadingProgress");

const settings = {
  address: "https://keep.example.com",
  apiKey: "key",
  apiKeyId: "key-id",
} as Parameters<typeof flushPendingReadingProgress>[0];
const scope = "https://keep.example.com|key-id";

beforeEach(() => {
  for (const storage of state.storages.values()) {
    (storage as { clearAll: () => void }).clearAll();
  }
  state.sent = [];
  state.signedInKey = "key";
});

describe("offline reading progress", () => {
  it("survives an app restart and then syncs the latest position", async () => {
    saveOfflineReadingProgress(scope, "b", {
      offset: 120,
      anchor: "Second paragraph",
      percent: 42,
    });

    expect(getOfflineReadingProgress(scope, "b")).toMatchObject({
      offset: 120,
      percent: 42,
      pending: true,
    });
    expect(getPendingReadingProgressCount(scope)).toBe(1);

    vi.resetModules();
    const restarted = await import("./offlineReadingProgress");
    expect(restarted.getOfflineReadingProgress(scope, "b")).toMatchObject({
      offset: 120,
      percent: 42,
      pending: true,
    });

    await expect(restarted.flushPendingReadingProgress(settings)).resolves.toBe(
      1,
    );
    expect(state.sent).toEqual([
      {
        bookmarkId: "b",
        readingProgressOffset: 120,
        readingProgressAnchor: "Second paragraph",
        readingProgressPercent: 42,
      },
    ]);
    expect(restarted.getOfflineReadingProgress(scope, "b")?.pending).toBe(
      false,
    );
    expect(restarted.getPendingReadingProgressCount(scope)).toBe(0);
  });
});
