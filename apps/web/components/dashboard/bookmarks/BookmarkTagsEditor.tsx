import React from "react";
import { toast } from "@/components/ui/sonner";
import { useTranslation } from "@/lib/i18n/client";

import type { ZBookmark } from "@karakeep/shared/types/bookmarks";
import { useTRPC } from "@karakeep/shared-react/trpc";
import { useUpdateBookmarkTags } from "@karakeep/shared-react/hooks/bookmarks";
import { useQuery } from "@tanstack/react-query";

import { TagsEditor } from "./TagsEditor";

export function BookmarkTagsEditor({
  bookmark,
  disabled,
  placeholder,
  variant,
}: {
  bookmark: ZBookmark;
  disabled?: boolean;
  placeholder?: string;
  variant?: "field" | "inline";
}) {
  const { t } = useTranslation();
  const api = useTRPC();
  const { mutate } = useUpdateBookmarkTags({
    onError: () => {
      toast({
        variant: "destructive",
        title: t("common.something_went_wrong"),
      });
    },
  });

  const { data: batchesData } = useQuery(
    api.aiTagging.list.queryOptions(
      { bookmarkId: bookmark.id, limit: 100 },
      { enabled: bookmark.tags.some((tag) => tag.attachedBy === "ai") },
    ),
  );

  // Sequence numbers follow the oldest-first order of the bookmark's batches,
  // matching the history panel's rows for the batches currently loaded.
  const aiTagSourceLabels = React.useMemo(() => {
    const batches = [...(batchesData?.batches ?? [])].sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
    const labels: Record<string, string> = {};
    batches.forEach((batch, index) => {
      labels[batch.id] = t("settings.ai.tag_source_ai_batch", {
        label: `#${index + 1}`,
      });
    });
    return labels;
  }, [batchesData, t]);

  const editor = (
    <TagsEditor
      tags={bookmark.tags}
      disabled={disabled}
      placeholder={placeholder}
      variant={variant}
      aiTagSourceLabels={aiTagSourceLabels}
      onAttach={({ tagName, tagId }) => {
        mutate({
          bookmarkId: bookmark.id,
          attach: [
            {
              tagName,
              tagId,
            },
          ],
          detach: [],
        });
      }}
      onDetach={({ tagId }) => {
        mutate({
          bookmarkId: bookmark.id,
          attach: [],
          detach: [{ tagId }],
        });
      }}
    />
  );

  // The inline chips sit beside list chips and the cards' tags, which are pills.
  return variant === "inline" ? (
    <div className="[&_.rounded]:rounded-full">{editor}</div>
  ) : (
    editor
  );
}
