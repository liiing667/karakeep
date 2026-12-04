import { CheckCircle2, Clock3, Loader2, XCircle } from "lucide-react";

import { useTranslation } from "@/lib/i18n/client";
import { cn } from "@/lib/utils";

import type { ZAiTaggingBatchStatus } from "@karakeep/shared/types/aiTagging";

export function BatchStatusBadge({
  status,
  className,
}: {
  status: ZAiTaggingBatchStatus;
  className?: string;
}) {
  const { t } = useTranslation();
  const config = {
    pending: {
      label: t("settings.ai.batch_status_pending"),
      Icon: Clock3,
      classes: "bg-muted text-muted-foreground",
      spin: false,
    },
    running: {
      label: t("settings.ai.batch_status_running"),
      Icon: Loader2,
      classes: "bg-blue-500/10 text-blue-700 dark:text-blue-400",
      spin: true,
    },
    success: {
      label: t("settings.ai.batch_status_success"),
      Icon: CheckCircle2,
      classes: "bg-green-500/10 text-green-700 dark:text-green-400",
      spin: false,
    },
    failed: {
      label: t("settings.ai.batch_status_failed"),
      Icon: XCircle,
      classes: "bg-destructive/10 text-destructive",
      spin: false,
    },
  } as const;

  const { label, Icon, classes, spin } = config[status];

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        classes,
        className,
      )}
    >
      <Icon className={cn("size-3.5", spin && "animate-spin")} />
      {label}
    </span>
  );
}
