import { eq } from "drizzle-orm";

import { db } from "@karakeep/db";
import { bookmarks, webhooksTable } from "@karakeep/db/schema";
import {
  addLogFields,
  WebhookQueue,
  ZWebhookRequest,
  zWebhookRequestSchema,
} from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";
import { DequeuedJob, getQueueClient } from "@karakeep/shared/queueing";
import { WebhooksRepo } from "@karakeep/trpc/models/webhooks.repo";

import { workerStatsCounter } from "../metrics";
import { fetchWithProxy } from "../network";
import { withWorkerEventLog, withWorkerTracing } from "../workerTracing";

export class WebhookWorker {
  static async build() {
    logger.info("Starting webhook worker ...");
    const worker = (await getQueueClient())!.createRunner<ZWebhookRequest>(
      WebhookQueue,
      {
        run: withWorkerTracing(
          "webhookWorker.run",
          withWorkerEventLog("webhookWorker.run", runWebhook),
        ),
        onComplete: async (job) => {
          workerStatsCounter.labels("webhook", "completed").inc();
          const jobId = job.id;
          logger.info(`[webhook][${jobId}] Completed successfully`);
          return Promise.resolve();
        },
        onError: async (job) => {
          workerStatsCounter.labels("webhook", "failed").inc();
          if (job.numRetriesLeft == 0) {
            workerStatsCounter.labels("webhook", "failed_permanent").inc();
          }
          const jobId = job.id;
          logger.error(
            `[webhook][${jobId}] webhook job failed: ${job.error}\n${job.error.stack}`,
          );
          return Promise.resolve();
        },
      },
      {
        concurrency: serverConfig.webhook.numWorkers,
        pollIntervalMs: 1000,
        timeoutSecs:
          serverConfig.webhook.timeoutSec *
            (serverConfig.webhook.retryTimes + 1) +
          1, //consider retry times, and timeout and add 1 second for other stuff
        validator: zWebhookRequestSchema,
      },
    );

    return worker;
  }
}

async function fetchBookmark(bookmarkId: string) {
  return await db.query.bookmarks.findFirst({
    where: eq(bookmarks.id, bookmarkId),
    with: {
      link: {
        columns: {
          url: true,
        },
      },
    },
  });
}

async function fetchUserWebhooks(userId: string) {
  return await db.query.webhooksTable.findMany({
    where: eq(webhooksTable.userId, userId),
  });
}

function canDeliverWebhookWithoutBookmark(
  operation: ZWebhookRequest["operation"],
) {
  return operation === "deleted";
}

async function deliverWebhook(
  jobId: string,
  url: string,
  token: string | null,
  body: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    const response = await fetchWithProxy(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token
          ? {
              Authorization: `Bearer ${token}`,
            }
          : {}),
      },
      body,
      signal: AbortSignal.timeout(serverConfig.webhook.timeoutSec * 1000),
    });

    if (!response.ok) {
      const error = `HTTP ${response.status}`;
      logger.error(`Webhook call to ${url} failed with status: ${response.status}`);
      return { success: false, error };
    }
    logger.info(`[webhook][${jobId}] Webhook to ${url} call succeeded`);
    return { success: true };
  } catch (error) {
    logger.error(`[webhook][${jobId}] Webhook to ${url} call failed: ${error}`);
    return { success: false, error: String(error) };
  }
}

async function runStoredDelivery(deliveryId: string) {
  const repo = new WebhooksRepo(db);
  const delivery = await repo.getDelivery(deliveryId);
  if (!delivery) {
    logger.info(
      `[webhook][${deliveryId}] Delivery row no longer exists. Skipping webhook`,
    );
    return;
  }
  if (delivery.status !== "pending") {
    logger.info(
      `[webhook][${deliveryId}] Delivery is already ${delivery.status}. Skipping webhook`,
    );
    return;
  }

  const webhook = await repo.get(delivery.webhookId);
  if (!webhook) {
    await repo.updateDelivery(deliveryId, {
      status: "cancelled",
      lastError: "Webhook no longer exists",
    });
    logger.info(
      `[webhook][${deliveryId}] Webhook no longer exists. Cancelling delivery`,
    );
    return;
  }

  const maxAttempts = serverConfig.webhook.retryTimes + 1;
  let attempts = delivery.attempts;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Re-read both rows before every attempt: disabling or deleting a webhook
    // must stop deliveries that were queued earlier, even mid-retry.
    const currentDelivery = await repo.getDelivery(deliveryId);
    const currentWebhook = await repo.get(delivery.webhookId);
    if (!currentDelivery || currentDelivery.status !== "pending") {
      if (currentDelivery) {
        logger.info(
          `[webhook][${deliveryId}] Delivery became ${currentDelivery.status} before attempt ${attempt}. Stopping`,
        );
      }
      return;
    }
    if (!currentWebhook || !currentWebhook.enabled) {
      await repo.updateDelivery(deliveryId, {
        status: "cancelled",
        lastError: "Webhook disabled",
      });
      logger.info(
        `[webhook][${deliveryId}] Webhook is disabled. Cancelling delivery`,
      );
      return;
    }

    const result = await deliverWebhook(
      deliveryId,
      currentWebhook.url,
      currentWebhook.token,
      currentDelivery.payload,
    );
    attempts++;

    if (result.success) {
      await repo.updateDelivery(deliveryId, {
        status: "delivered",
        attempts,
        lastError: null,
      });
      return;
    }

    await repo.updateDelivery(deliveryId, {
      attempts,
      lastError: result.error ?? "Delivery failed",
      ...(attempt === maxAttempts ? { status: "failed" as const } : {}),
    });
    if (attempt < maxAttempts) {
      logger.info(
        `[webhook][${deliveryId}] Retrying webhook call to ${currentWebhook.url}, attempt ${attempt + 1}`,
      );
    }
  }
}

async function runLegacyWebhook(job: DequeuedJob<ZWebhookRequest>) {
  const jobId = job.id;
  const { bookmarkId, operation } = job.data;
  addLogFields<"webhookWorker.run">({
    "bookmark.id": bookmarkId,
    "webhook.operation": operation,
  });
  const bookmark = await fetchBookmark(bookmarkId);
  if (!bookmark && !canDeliverWebhookWithoutBookmark(operation)) {
    logger.info(
      `[webhook][${jobId}] Bookmark with id ${bookmarkId} not found for "${operation}" webhook. Skipping webhook`,
    );
    return;
  }

  const userId = job.data.userId ?? bookmark?.userId;
  if (!userId) {
    logger.error(
      `[webhook][${jobId}] Failed to find user for bookmark with id ${bookmarkId}. Skipping webhook`,
    );
    return;
  }

  const webhooks = await fetchUserWebhooks(userId);

  logger.info(
    `[webhook][${jobId}] Starting a webhook job for bookmark with id "${bookmarkId} for operation "${job.data.operation}"`,
  );

  const matchingWebhooks = webhooks.filter((w) =>
    w.enabled && w.events.includes(job.data.operation),
  );
  addLogFields<"webhookWorker.run">({
    "webhook.matching_count": matchingWebhooks.length,
  });

  let deliveredCount = 0;
  await Promise.allSettled(
    matchingWebhooks.map(async (webhook) => {
      const url = webhook.url;
      const webhookToken = webhook.token;
      const maxAttempts = serverConfig.webhook.retryTimes + 1;
      let attempt = 0;
      let success = false;

      while (attempt < maxAttempts && !success) {
        const result = await deliverWebhook(
          jobId,
          url,
          webhookToken,
          JSON.stringify({
            jobId,
            bookmarkId,
            userId,
            url: bookmark?.link ? bookmark.link.url : undefined,
            type: bookmark?.type,
            operation: job.data.operation,
          }),
        );
        success = result.success;
        attempt++;
        if (!success && attempt < maxAttempts) {
          logger.info(
            `[webhook][${jobId}] Retrying webhook call to ${url}, attempt ${attempt + 1}`,
          );
        }
      }
      if (success) {
        deliveredCount++;
      }
    }),
  );
  addLogFields<"webhookWorker.run">({
    "webhook.delivered_count": deliveredCount,
    "webhook.failed_count": matchingWebhooks.length - deliveredCount,
  });
}

async function runWebhook(job: DequeuedJob<ZWebhookRequest>) {
  const deliveryId = job.data.deliveryId;
  if (!deliveryId) {
    // Jobs queued before stored deliveries existed.
    return await runLegacyWebhook(job);
  }
  return await runStoredDelivery(deliveryId);
}
