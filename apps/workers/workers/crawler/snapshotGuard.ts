// Decides whether a freshly rendered page is a complete snapshot worth
// publishing over the bookmark's previous generation. A blocked/challenge
// page, or a render with no readable article content, is not: publishing it
// would blank the bookmark's content (and drop its banner) even though the
// previous snapshot was perfectly usable.

import { isLikelyChallengePage } from "../utils/html/interstitials";
import { shouldRetryCrawlStatusCode } from "../utils/crawlerUtils";

export interface SnapshotCandidate {
  /** Final HTTP status code of the render (null when unavailable). */
  statusCode: number | null;
  /** Raw rendered HTML, used for bot-challenge detection. */
  htmlContent?: string | null;
  /** Title parsed from the rendered DOM. */
  title?: string | null;
  /** Readability-extracted article HTML. Null means no article was found. */
  readableContent?: string | null;
}

export interface SnapshotVerdict {
  complete: boolean;
  /** Machine-stable reason, attached to logs/spans when the snapshot is rejected. */
  reason: "complete" | "retryable_status" | "challenge_page" | "empty_content";
}

/**
 * Whether the render can replace the bookmark's current snapshot.
 *
 * Conservative on purpose: when in doubt, keep the previous generation and
 * fail the crawl so the user can retry, rather than publish an empty page.
 */
export function assessSnapshot(candidate: SnapshotCandidate): SnapshotVerdict {
  if (shouldRetryCrawlStatusCode(candidate.statusCode)) {
    return { complete: false, reason: "retryable_status" };
  }
  if (
    isLikelyChallengePage({
      title: candidate.title,
      htmlContent: candidate.htmlContent,
    })
  ) {
    return { complete: false, reason: "challenge_page" };
  }
  if (!candidate.readableContent || !candidate.readableContent.trim()) {
    return { complete: false, reason: "empty_content" };
  }
  return { complete: true, reason: "complete" };
}

/** Human-readable description of why a snapshot was rejected, for logs. */
export function describeSnapshotRejection(reason: SnapshotVerdict["reason"]) {
  switch (reason) {
    case "retryable_status":
      return "the page responded with a retryable blocked/error status code";
    case "challenge_page":
      return "the rendered page looks like a bot-challenge or block page";
    case "empty_content":
      return "the rendered page has no readable article content";
    case "complete":
      return "the snapshot is complete";
  }
}
