import { useClientConfig } from "@/lib/clientConfig";

/**
 * Whether AI tagging can actually run in this deployment: the server-wide
 * auto-tagging flag is on and an inference provider is configured. Retry /
 * re-run controls use this so they never enqueue a batch that the worker would
 * skip (which would leave the batch stuck in "pending").
 */
export function useAiTaggingAvailable(): boolean {
  const clientConfig = useClientConfig();
  return Boolean(
    clientConfig?.inference?.enableAutoTagging &&
    clientConfig?.inference?.isConfigured,
  );
}
