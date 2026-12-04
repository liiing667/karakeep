import Link from "next/link";
import { formatDistanceToNow } from "date-fns";
import { History, RotateCw, Sparkles } from "lucide-react";

import { ActionButton } from "@/components/ui/action-button";
import { Badge } from "@/components/ui/badge";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { useTranslation } from "@/lib/i18n/client";

import type { ZAiTaggingBatchWithBookmark } from "@karakeep/shared/types/aiTagging";
import { useTRPC } from "@karakeep/shared-react/trpc";
import { useQuery } from "@tanstack/react-query";

import { BatchStatusBadge } from "../ai-tagging/BatchStatusBadge";
import { useAiTaggingAvailable } from "../ai-tagging/useAiTaggingAvailable";
import { useAiTaggingRetry } from "../ai-tagging/useAiTaggingRetry";
import { SettingsSection } from "./SettingsPage";

const BATCH_PAGE_LIMIT = 30;

function TriggerLabel({
  trigger,
}: {
  trigger: ZAiTaggingBatchWithBookmark["trigger"];
}) {
  const { t } = useTranslation();
  const key =
    trigger === "retry"
      ? "settings.ai.batch_trigger_retry"
      : trigger === "manual"
        ? "settings.ai.batch_trigger_manual"
        : "settings.ai.batch_trigger_auto";
  return <span className="text-muted-foreground">{t(key)}</span>;
}

function BatchRow({ batch }: { batch: ZAiTaggingBatchWithBookmark }) {
  const { t } = useTranslation();
  const retryMutation = useAiTaggingRetry();
  const taggingAvailable = useAiTaggingAvailable();

  return (
    <li className="rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <BatchStatusBadge status={batch.status} />
        <TriggerLabel trigger={batch.trigger} />
        {batch.attempt > 1 && (
          <span className="text-xs text-muted-foreground">
            {t("settings.ai.batch_attempt", { count: batch.attempt })}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          {formatDistanceToNow(batch.createdAt, { addSuffix: true })}
        </span>
        <div className="ml-auto">
          {taggingAvailable &&
          (batch.status === "failed" || batch.status === "success") ? (
            <ActionButton
              variant="outline"
              size="sm"
              loading={retryMutation.isPending}
              onClick={() => retryMutation.mutate({ batchId: batch.id })}
            >
              <RotateCw className="size-3.5" />
              {batch.status === "failed"
                ? t("settings.ai.batch_retry")
                : t("settings.ai.batch_run_again")}
            </ActionButton>
          ) : null}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {batch.bookmark ? (
          <Link
            href={`/dashboard/preview/${batch.bookmark.id}`}
            className="max-w-full truncate text-sm font-medium text-foreground underline-offset-2 hover:underline"
            title={
              batch.bookmark.title ?? batch.bookmark.url ?? batch.bookmark.id
            }
          >
            {batch.bookmark.title || batch.bookmark.url || batch.bookmark.id}
          </Link>
        ) : (
          <span className="text-sm font-medium">{batch.bookmarkId}</span>
        )}
      </div>

      <div className="mt-2 flex flex-wrap gap-1">
        {batch.suggestedTags.length === 0 ? (
          <span className="text-xs text-muted-foreground">
            {t("settings.ai.batch_no_tags")}
          </span>
        ) : (
          batch.suggestedTags.map((tag) => (
            <Badge
              key={tag}
              variant="secondary"
              className="gap-1 bg-purple-500/10 font-normal text-purple-700 dark:bg-purple-400/10 dark:text-purple-300"
            >
              <Sparkles className="size-3" />
              {tag}
            </Badge>
          ))
        )}
      </div>

      {batch.status === "failed" && batch.error && (
        <p
          className="mt-2 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
          title={batch.error}
        >
          <span className="font-medium">{t("settings.ai.batch_error")}: </span>
          {batch.error}
        </p>
      )}
    </li>
  );
}

export function AiTaggingBatchesSection() {
  const api = useTRPC();
  const { t } = useTranslation();
  const { data, isLoading } = useQuery(
    api.aiTagging.list.queryOptions(
      { limit: BATCH_PAGE_LIMIT },
      {
        refetchInterval: (query) => {
          const batches = query.state.data?.batches ?? [];
          return batches.some(
            (b) => b.status === "pending" || b.status === "running",
          )
            ? 2000
            : false;
        },
      },
    ),
  );

  const batches = data?.batches ?? [];

  return (
    <SettingsSection
      title={t("settings.ai.batches_title")}
      description={t("settings.ai.batches_description")}
    >
      {isLoading ? (
        <div className="py-6 text-center text-sm text-muted-foreground">…</div>
      ) : batches.length === 0 ? (
        <Empty className="p-4 md:p-6">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <History />
            </EmptyMedia>
            <EmptyTitle className="text-base">
              {t("settings.ai.batches_empty")}
            </EmptyTitle>
            <EmptyDescription>
              {t("settings.ai.batches_empty_description")}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="flex flex-col gap-2">
          {batches.map((batch) => (
            <BatchRow key={batch.id} batch={batch} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
