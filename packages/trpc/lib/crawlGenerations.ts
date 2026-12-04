import { eq, sql } from "drizzle-orm";

import type { DB } from "@karakeep/db";
import { bookmarkLinks } from "@karakeep/db/schema";

/**
 * Advances the token that guards a link's regular crawl output. Jobs carry the
 * returned generation, and the crawler only publishes while it is still current.
 */
export async function nextCrawlGeneration(
  db: DB,
  bookmarkId: string,
): Promise<number> {
  const [row] = await db
    .update(bookmarkLinks)
    .set({ crawlGeneration: sql`${bookmarkLinks.crawlGeneration} + 1` })
    .where(eq(bookmarkLinks.id, bookmarkId))
    .returning({ generation: bookmarkLinks.crawlGeneration });
  if (!row) {
    throw new Error(`Bookmark ${bookmarkId} not found`);
  }
  return row.generation;
}

/**
 * Same guard for on-demand saved copies. It is separate from the crawl
 * generation because an offline copy capture must not cancel a crawl that is
 * already publishing the bookmark's content.
 */
export async function nextArchiveGeneration(
  db: DB,
  bookmarkId: string,
): Promise<number> {
  const [row] = await db
    .update(bookmarkLinks)
    .set({ archiveGeneration: sql`${bookmarkLinks.archiveGeneration} + 1` })
    .where(eq(bookmarkLinks.id, bookmarkId))
    .returning({ generation: bookmarkLinks.archiveGeneration });
  if (!row) {
    throw new Error(`Bookmark ${bookmarkId} not found`);
  }
  return row.generation;
}
