import { formatDistanceToNow } from "date-fns";
import { History, RotateCw, Sparkles } from "lucide-react";

import { ActionButton } from "@/components/ui/action-button";
import { Badge } from "@/components/ui/badge";
import { useTranslation } from "@/lib/i18n/client";

import type { ZAiTaggingBatch } from "@karakeep/shared/types/aiTagging";
import { useTRPC } from "@karakeep/shared-react/trpc";
import { useQuery } from "@tanstack/react-query";

import { BatchStatusBadge } from "@/components/ai-tagging/BatchStatusBadge";
import { useAiTaggingAvailable } from "@/components/ai-tagging/useAiTaggingAvailable";
import { useAiTaggingRetry } from "@/components/ai-tagging/useAiTaggingRetry";

function BookmarkBatchRow({ batch }: { batch: ZAiTaggingBatch }) {
  const { t } = useTranslation();
  const taggingAvailable = useAiTaggingAvailable();
  const retryMutation = useAiTaggingRetry({
    successMessage: t("settings.ai.batch_retry_queued"),
    errorMessage: t("settings.ai.batch_retry_failed"),
  });

  return (
    <li className="rounded-md border p-2">
      <div className="flex items-center gap-1.5">
        <BatchStatusBadge status={batch.status} />
        <span className="ml-auto text-[11px] text-muted-foreground">
          {formatDistanceToNow(batch.createdAt, { addSuffix: true })}
        </span>
      </div>
      {batch.suggestedTags.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {batch.suggestedTags.map((tag) => (
            <Badge
              key={tag}
              variant="secondary"
              className="gap-1 bg-purple-500/10 px-1.5 py-0 text-[11px] font-normal text-purple-700 dark:bg-purple-400/10 dark:text-purple-300"
            >
              <Sparkles className="size-2.5" />
              {tag}
            </Badge>
          ))}
        </div>
      )}
      {batch.status === "failed" && (
        <p
          className="mt-1 line-clamp-3 rounded bg-destructive/10 px-1.5 py-1 text-[11px] text-destructive"
          title={batch.error ?? undefined}
        >
          {batch.error || t("settings.ai.batch_status_failed")}
        </p>
      )}
      {batch.status === "failed" && (
        <ActionButton
          variant="outline"
          size="sm"
          className="mt-1.5 h-7 px-2 text-xs"
          loading={retryMutation.isPending}
          disabled={!taggingAvailable}
          onClick={() => retryMutation.mutate({ batchId: batch.id })}
        >
          <RotateCw className="size-3" />
          {t("settings.ai.batch_retry")}
        </ActionButton>
      )}
    </li>
  );
}

export function BookmarkAiTaggingPanel({ bookmarkId }: { bookmarkId: string }) {
  const api = useTRPC();
  const { t } = useTranslation();
  const taggingAvailable = useAiTaggingAvailable();
  const rerunMutation = useAiTaggingRetry({
    successMessage: t("settings.ai.batch_rerun_queued"),
    errorMessage: t("settings.ai.batch_rerun_failed"),
  });

  const { data } = useQuery(
    api.aiTagging.list.queryOptions(
      { bookmarkId, limit: 20 },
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
  const hasActive = batches.some(
    (b) => b.status === "pending" || b.status === "running",
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1 text-sm font-medium">
          <History className="size-3.5 text-muted-foreground" />
          {t("settings.ai.bookmark_batches_title")}
        </span>
        <ActionButton
          variant="outline"
          size="sm"
          className="ml-auto h-7 px-2 text-xs"
          loading={rerunMutation.isPending || hasActive}
          disabled={!taggingAvailable}
          onClick={() => rerunMutation.mutate({ bookmarkId })}
        >
          <RotateCw className="size-3" />
          {t("settings.ai.bookmark_rerun_tagging")}
        </ActionButton>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.ai.bookmark_batches_description")}
      </p>
      {!taggingAvailable && (
        <p className="text-xs text-muted-foreground">
          {t("settings.ai.batches_unavailable")}
        </p>
      )}
      {batches.length > 0 && (
        <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-0.5">
          {batches.map((batch) => (
            <BookmarkBatchRow key={batch.id} batch={batch} />
          ))}
        </ul>
      )}
    </div>
  );
}
