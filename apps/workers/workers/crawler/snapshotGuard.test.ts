import { describe, expect, it } from "vitest";

import { assessSnapshot, describeSnapshotRejection } from "./snapshotGuard";

describe("assessSnapshot", () => {
  it("accepts a normal rendered article", () => {
    expect(
      assessSnapshot({
        statusCode: 200,
        title: "My article",
        htmlContent: "<html><body><p>Hello</p></body></html>",
        readableContent: "<p>Hello world</p>",
      }),
    ).toEqual({ complete: true, reason: "complete" });
  });

  it("rejects retryable blocked status codes even on the last attempt", () => {
    expect(
      assessSnapshot({
        statusCode: 403,
        title: "Forbidden",
        htmlContent: "<html><body>denied</body></html>",
        readableContent: "<p>denied</p>",
      }),
    ).toEqual({ complete: false, reason: "retryable_status" });
    expect(
      assessSnapshot({
        statusCode: 503,
        readableContent: "<p>service unavailable</p>",
      }),
    ).toEqual({ complete: false, reason: "retryable_status" });
  });

  it("rejects challenge pages served with a 200", () => {
    expect(
      assessSnapshot({
        statusCode: 200,
        title: "Just a moment...",
        htmlContent:
          "<html><body><script>cf_chl_opt={}</script>Verifying</body></html>",
        readableContent: "<p>Verifying you are human</p>",
      }),
    ).toEqual({ complete: false, reason: "challenge_page" });
  });

  it("rejects renders with no readable content (blank snapshots)", () => {
    expect(
      assessSnapshot({
        statusCode: 200,
        title: "Empty",
        htmlContent: "<html><body></body></html>",
        readableContent: null,
      }),
    ).toEqual({ complete: false, reason: "empty_content" });
    expect(
      assessSnapshot({
        statusCode: 200,
        readableContent: "   \n\t ",
      }),
    ).toEqual({ complete: false, reason: "empty_content" });
  });

  it("treats a missing status code as non-blocking", () => {
    expect(
      assessSnapshot({
        statusCode: null,
        title: "Article",
        readableContent: "<p>content</p>",
      }),
    ).toEqual({ complete: true, reason: "complete" });
  });

  it("has a log description for every rejection reason", () => {
    for (const reason of [
      "retryable_status",
      "challenge_page",
      "empty_content",
    ] as const) {
      expect(describeSnapshotRejection(reason)).toBeTruthy();
    }
  });
});
