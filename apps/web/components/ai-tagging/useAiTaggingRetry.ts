import { toast } from "@/components/ui/sonner";
import { useTranslation } from "@/lib/i18n/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useTRPC } from "@karakeep/shared-react/trpc";

/**
 * Queues a new AI tagging batch (retry of a previous batch or a fresh run for
 * a bookmark) and refreshes every batch list, including the per-bookmark
 * history shown in the bookmark detail.
 */
export function useAiTaggingRetry(options?: {
  successMessage?: string;
  errorMessage?: string;
}) {
  const api = useTRPC();
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  return useMutation(
    api.aiTagging.retry.mutationOptions({
      onSuccess: () => {
        toast({
          description:
            options?.successMessage ?? t("settings.ai.batch_retry_queued"),
        });
        void queryClient.invalidateQueries(api.aiTagging.list.pathFilter());
      },
      onError: () => {
        toast({
          variant: "destructive",
          title: options?.errorMessage ?? t("settings.ai.batch_retry_failed"),
        });
      },
    }),
  );
}
