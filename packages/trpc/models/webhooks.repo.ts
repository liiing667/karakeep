import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";

import type { DB } from "@karakeep/db";
import {
  bookmarks,
  webhookDeliveriesTable,
  webhooksTable,
} from "@karakeep/db/schema";
import {
  zNewWebhookSchema,
  zUpdateWebhookSchema,
} from "@karakeep/shared/types/webhooks";

type Webhook = typeof webhooksTable.$inferSelect;
type NewWebhookDelivery = typeof webhookDeliveriesTable.$inferInsert;

export class WebhooksRepo {
  constructor(private db: DB) {}

  async get(id: string): Promise<Webhook | null> {
    const webhook = await this.db.query.webhooksTable.findFirst({
      where: eq(webhooksTable.id, id),
    });
    return webhook ?? null;
  }

  async create(
    userId: string,
    input: z.infer<typeof zNewWebhookSchema>,
  ): Promise<Webhook> {
    const [result] = await this.db
      .insert(webhooksTable)
      .values({
        url: input.url,
        events: input.events,
        token: input.token ?? null,
        userId,
      })
      .returning();

    return result;
  }

  async countByUser(userId: string): Promise<number> {
    const [result] = await this.db
      .select({ count: count() })
      .from(webhooksTable)
      .where(eq(webhooksTable.userId, userId));
    return result.count;
  }

  async getAll(userId: string): Promise<Webhook[]> {
    return await this.db.query.webhooksTable.findMany({
      where: eq(webhooksTable.userId, userId),
    });
  }

  async delete(id: string): Promise<boolean> {
    const res = await this.db
      .delete(webhooksTable)
      .where(eq(webhooksTable.id, id));
    return res.changes > 0;
  }

  async update(
    id: string,
    input: z.infer<typeof zUpdateWebhookSchema>,
  ): Promise<Webhook | null> {
    const values: Partial<typeof webhooksTable.$inferInsert> = {};
    if (input.url !== undefined) {
      values.url = input.url;
    }
    if (input.events !== undefined) {
      values.events = input.events;
    }
    if (input.token !== undefined) {
      values.token = input.token;
    }
    if (input.enabled !== undefined) {
      values.enabled = input.enabled;
    }
    if (Object.keys(values).length === 0) {
      return await this.get(id);
    }
    const result = await this.db
      .update(webhooksTable)
      .set(values)
      .where(eq(webhooksTable.id, id))
      .returning();

    return result[0] ?? null;
  }

  async getBookmarkSnapshot(bookmarkId: string) {
    return await this.db.query.bookmarks.findFirst({
      where: eq(bookmarks.id, bookmarkId),
      columns: {
        id: true,
        userId: true,
        type: true,
      },
      with: {
        link: {
          columns: {
            url: true,
          },
        },
      },
    });
  }

  async createDeliveries(
    deliveries: NewWebhookDelivery[],
  ): Promise<(typeof webhookDeliveriesTable.$inferSelect)[]> {
    if (deliveries.length === 0) {
      return [];
    }
    return await this.db
      .insert(webhookDeliveriesTable)
      .values(deliveries)
      .returning();
  }

  async getDelivery(
    id: string,
  ): Promise<typeof webhookDeliveriesTable.$inferSelect | null> {
    const delivery = await this.db.query.webhookDeliveriesTable.findFirst({
      where: eq(webhookDeliveriesTable.id, id),
    });
    return delivery ?? null;
  }

  async getDeliveriesForUser(userId: string, limit: number) {
    return await this.db
      .select({
        id: webhookDeliveriesTable.id,
        webhookId: webhookDeliveriesTable.webhookId,
        webhookUrl: webhooksTable.url,
        bookmarkId: webhookDeliveriesTable.bookmarkId,
        operation: webhookDeliveriesTable.operation,
        status: webhookDeliveriesTable.status,
        attempts: webhookDeliveriesTable.attempts,
        lastError: webhookDeliveriesTable.lastError,
        createdAt: webhookDeliveriesTable.createdAt,
        updatedAt: webhookDeliveriesTable.updatedAt,
      })
      .from(webhookDeliveriesTable)
      .innerJoin(
        webhooksTable,
        eq(webhookDeliveriesTable.webhookId, webhooksTable.id),
      )
      .where(eq(webhooksTable.userId, userId))
      .orderBy(desc(webhookDeliveriesTable.createdAt))
      .limit(limit);
  }

  async cancelPendingDeliveries(webhookId: string): Promise<number> {
    const result = await this.db
      .update(webhookDeliveriesTable)
      .set({
        status: "cancelled",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(webhookDeliveriesTable.webhookId, webhookId),
          eq(webhookDeliveriesTable.status, "pending"),
        ),
      );
    return result.changes;
  }

  async updateDelivery(
    id: string,
    values: {
      status?: typeof webhookDeliveriesTable.$inferSelect.status;
      attempts?: number;
      lastError?: string | null;
    },
  ): Promise<void> {
    await this.db
      .update(webhookDeliveriesTable)
      .set({
        ...values,
        updatedAt: new Date(),
      })
      .where(eq(webhookDeliveriesTable.id, id));
  }

  async persistDeliveryPayload(id: string, payload: string): Promise<void> {
    await this.db
      .update(webhookDeliveriesTable)
      .set({ payload, updatedAt: new Date() })
      .where(eq(webhookDeliveriesTable.id, id));
  }
}
