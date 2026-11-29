import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { normalizeProjectTitleInstructions, sanitizeGeneratedTitle } from "./lib/thread-naming.ts";

const PROJECT_TITLE_INSTRUCTIONS_PATH = ".agents/GTD_NAMING.md";

export type ThreadRenameResult =
  | {
      ok: true;
      previousTitle: string | null;
      title: string;
      projectId: string;
      environmentId: string | null;
    }
  | { ok: false; error: string };

export interface ThreadNamer {
  /** Sets a title the thread's agent chose. */
  renameThread(threadId: string, title: string): Promise<ThreadRenameResult>;
  /** Threads whose naming is in flight, kept for RPC compatibility. */
  listNamingThreads(): string[];
}

export function createThreadNamer(bb: BbPluginApi): ThreadNamer {
  return {
    listNamingThreads: () => [],
    async renameThread(threadId, requested) {
      const title = sanitizeGeneratedTitle(requested);
      if (title === null) {
        return {
          ok: false,
          error: "The title needs at least one letter or digit after any emoji or [scope] prefix.",
        };
      }
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        const previousTitle = thread.title;
        if (title !== previousTitle) await bb.sdk.threads.update({ threadId, title });
        return {
          ok: true,
          previousTitle,
          title,
          projectId: thread.projectId,
          environmentId: thread.environmentId,
        };
      } catch (error) {
        return { ok: false, error: describeError(error) };
      }
    },
  };
}

/**
 * The project's `.agents/GTD_NAMING.md` rules: "" when it has none or the file
 * is unusable, `null` while the workspace is still provisioning.
 */
export async function loadProjectTitleInstructions(
  bb: BbPluginApi,
  environmentId: string | null,
): Promise<string | null> {
  if (environmentId === null) return "";

  try {
    const environment = await bb.sdk.environments.get({ environmentId });
    if (environment.status !== "ready") return null;
    if (environment.path === null) return "";

    const file = await bb.sdk.files.read({
      hostId: environment.hostId,
      path: join(environment.path, PROJECT_TITLE_INSTRUCTIONS_PATH),
      rootPath: environment.path,
    });
    if (file.contentEncoding !== "utf8") {
      bb.log.warn(
        `${PROJECT_TITLE_INSTRUCTIONS_PATH} is not UTF-8; using default title instructions`,
      );
      return "";
    }
    return normalizeProjectTitleInstructions(file.content);
  } catch (error) {
    if (!isMissingFileError(error)) {
      bb.log.warn(
        `could not read naming rules for environment ${environmentId}: ${describeError(error)}`,
      );
    }
    return "";
  }
}

function isMissingFileError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  return /ENOENT|ENOTDIR|no such file|not found|does not exist/iu.test(describeError(error));
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
