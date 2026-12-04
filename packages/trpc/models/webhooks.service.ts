import { TRPCError } from "@trpc/server";
import { z } from "zod";

import type { DB } from "@karakeep/db";
import type { webhooksTable } from "@karakeep/db/schema";
import serverConfig from "@karakeep/shared/config";
import type { ZWebhookDelivery } from "@karakeep/shared/types/webhooks";
import {
  zNewWebhookSchema,
  zUpdateWebhookSchema,
} from "@karakeep/shared/types/webhooks";

import type { Actor, Authorized } from "../lib/actor";
import { actorUserId, assertOwnership, authorize } from "../lib/actor";
import { WebhooksRepo } from "./webhooks.repo";
import {
  WebhookQueue,
  ZWebhookPayload,
  ZWebhookRequest,
} from "@karakeep/shared-server";
import { EnqueueOptions } from "@karakeep/shared/queueing";

type Webhook = typeof webhooksTable.$inferSelect;

export class WebhooksService {
  private repo: WebhooksRepo;

  constructor(db: DB) {
    this.repo = new WebhooksRepo(db);
  }

  async get(actor: Actor, id: string): Promise<Authorized<Webhook>> {
    const webhook = await this.repo.get(id);
    if (!webhook) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Webhook not found",
      });
    }
    return authorize(webhook, () => assertOwnership(actor, webhook.userId));
  }

  async create(
    actor: Actor,
    input: z.infer<typeof zNewWebhookSchema>,
  ): Promise<Webhook> {
    const userId = actorUserId(actor);
    const webhookCount = await this.repo.countByUser(userId);
    const maxWebhooks = serverConfig.webhook.maxWebhooksPerUser;
    if (webhookCount >= maxWebhooks) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Maximum number of webhooks (${maxWebhooks}) reached`,
      });
    }

    return await this.repo.create(userId, input);
  }

  async update(
    webhook: Authorized<Webhook>,
    input: z.infer<typeof zUpdateWebhookSchema>,
  ): Promise<Webhook> {
    const updated = await this.repo.update(webhook.id, input);
    if (!updated) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (input.enabled === false) {
      // Stop deliveries that were queued while the webhook was still enabled.
      // The worker also re-checks `enabled`, so jobs that are already running
      // won't deliver another attempt.
      await this.repo.cancelPendingDeliveries(webhook.id);
    }
    return updated;
  }

  async getAll(actor: Actor): Promise<Webhook[]> {
    return await this.repo.getAll(actorUserId(actor));
  }

  async getDeliveries(
    actor: Actor,
    limit: number,
  ): Promise<ZWebhookDelivery[]> {
    return await this.repo.getDeliveriesForUser(actorUserId(actor), limit);
  }

  async delete(webhook: Authorized<Webhook>): Promise<void> {
    const deleted = await this.repo.delete(webhook.id);
    if (!deleted) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
  }

  async triggerWebhook(
    bookmarkId: string,
    operation: ZWebhookRequest["operation"],
    userId: string,
    opts?: EnqueueOptions,
  ) {
    const webhooks = await this.repo.getAll(userId);
    const matchingWebhooks = webhooks.filter(
      (webhook) => webhook.enabled && webhook.events.includes(operation),
    );
    if (matchingWebhooks.length === 0) {
      return;
    }

    // Snapshot the bookmark now, while the event is being produced. The worker
    // must never re-read it, otherwise a retry can send fields that changed
    // after the event and look like a second event to the receiver.
    const bookmark = await this.repo.getBookmarkSnapshot(bookmarkId);
    const deliverableUserId = userId || bookmark?.userId;
    if (!deliverableUserId) {
      return;
    }
    if (!bookmark && operation !== "deleted") {
      return;
    }

    const deliveries = await this.repo.createDeliveries(
      matchingWebhooks.map((webhook) => {
        const payload: ZWebhookPayload = {
          // Filled below once the delivery row has its stable id.
          jobId: "",
          bookmarkId,
          userId: deliverableUserId,
          url: bookmark?.link?.url,
          type: bookmark?.type,
          operation,
        };
        return {
          webhookId: webhook.id,
          bookmarkId,
          operation,
          payload: JSON.stringify(payload),
        };
      }),
    );

    const jobs = deliveries.map(async (delivery) => {
      const payload = JSON.parse(delivery.payload) as ZWebhookPayload;
      payload.jobId = delivery.id;
      const stablePayload = JSON.stringify(payload);
      await this.repo.persistDeliveryPayload(delivery.id, stablePayload);
      await WebhookQueue.enqueue(
        {
          bookmarkId,
          userId: deliverableUserId,
          operation,
          deliveryId: delivery.id,
          payload,
        },
        {
          ...opts,
          idempotencyKey: `webhook-delivery:${delivery.id}`,
        },
      );
    });
    await Promise.all(jobs);
  }
}
