import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import { z } from "zod";
import type { DocumentFile, DocumentSource, StoredDocument } from "../contract/documents.ts";
import { IMPORTS_AGENTS } from "./preview.ts";
import { isNotFound } from "../core/not-found.ts";
import type { MergeState } from "../contract/projects.ts";

const files = instructionFiles(import.meta.url);

const lineSet = (markdown: string) =>
  new Set(
    markdown
      .split("\n")
      .map((line) => line.trim().replace(/\s+/g, " "))
      .filter((line) => line !== ""),
  );

/** How many lines of CLAUDE.md the agents that read AGENTS.md never see. */
export function onlyInClaude(claude: string, agents: string): number {
  const shared = lineSet(agents);
  return [...lineSet(claude.replace(IMPORTS_AGENTS, ""))].filter((line) => !shared.has(line))
    .length;
}

export function projectHandlers(
  bb: BbPluginApi,
  read: (file: DocumentFile) => Promise<StoredDocument>,
) {
  const starting = new Map<string, Promise<{ threadId: string }>>();
  const key = ({ hostId, rootPath }: DocumentSource) => `merge:${hostId}:${rootPath}`;

  /** The merge thread this checkout last started, or null once it is archived or deleted. */
  async function mergeThread(source: DocumentSource): Promise<MergeState["thread"]> {
    const id = z.string().safeParse(await bb.storage.kv.get(key(source))).data;
    if (id === undefined) return null;
    try {
      const thread = await bb.sdk.threads.get({ threadId: id });
      if (thread.archivedAt === null)
        return {
          id,
          state: ["active", "starting"].includes(thread.status) ? "running" : "stopped",
        };
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    await bb.storage.kv.delete(key(source));
    return null;
  }

  async function mergeState(source: DocumentSource): Promise<MergeState> {
    const [claude, agents, thread] = await Promise.all([
      read({ ...source, path: "CLAUDE.md" }),
      read({ ...source, path: "AGENTS.md" }),
      mergeThread(source),
    ]);
    const lines = claude.sha256 === null ? 0 : onlyInClaude(claude.content, agents.content);
    return { lines, thread };
  }

  return {
    mergeState,
    startMerge(source: DocumentSource): Promise<{ threadId: string }> {
      const running = starting.get(key(source));
      if (running !== undefined) return running;
      const run = (async () => {
        const { lines, thread } = await mergeState(source);
        if (thread?.state === "running") return { threadId: thread.id };
        if (lines === 0)
          throw new Refusal({ code: "conflict", message: "CLAUDE.md has nothing left to merge." });
        const { id } = await bb.sdk.threads.spawn({
          projectId: source.projectId,
          environment: {
            type: "host",
            hostId: source.hostId,
            workspace: { type: "unmanaged", path: source.rootPath },
          },
          title: "Merge CLAUDE.md into AGENTS.md",
          pluginMetadata: { kind: "merge-claude-md" },
          prompt: files.read("merge-claude-md", { path: `\`${source.rootPath}\`` }),
        });
        await bb.storage.kv.set(key(source), id);
        return { threadId: id };
      })().finally(() => starting.delete(key(source)));
      starting.set(key(source), run);
      return run;
    },
  };
}
