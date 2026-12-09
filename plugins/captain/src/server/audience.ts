import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * GenUI gives its instructions and `check_ui` only to threads a person reads.
 * It reads `audience` from its own metadata namespace, and a spawn seeds only
 * the spawner's, so the mark is a separate write under GenUI's id.
 */
const GENUI_PLUGIN_ID = "genui";

/** A bb SDK error for a thread that no longer exists. */
export function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
}

/** Mark a Captain's thread person-facing for GenUI. Returns a warning instead of failing. */
export async function markPersonFacing(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
): Promise<string | null> {
  try {
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      pluginId: GENUI_PLUGIN_ID,
      set: { audience: "person" },
    });
    return null;
  } catch (error) {
    return `${threadId} not marked person-facing for GenUI: ${(error as Error).message}`;
  }
}
