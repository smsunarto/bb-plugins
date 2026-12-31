import { instructionFiles } from "@bb-plugins/instructions";
import { Context, Effect, Fiber, FiberMap, Layer, Option } from "effect";
import { z } from "zod";
import type { DocumentSource } from "../contract/documents.ts";
import type { MergeState } from "../contract/projects.ts";
import { isNotFound } from "../core/not-found.ts";
import { Documents } from "./documents.ts";
import { attempt, conflict, PluginApi } from "./plugin-api.ts";
import { IMPORTS_AGENTS } from "./preview.ts";

const files = instructionFiles(import.meta.url);

const lineSet = (markdown: string) =>
  new Set(
    markdown
      .split("\n")
      .map((line) => line.trim().replace(/\s+/g, " "))
      .filter((line) => line !== ""),
  );

/** How many lines of CLAUDE.md the agents that read AGENTS.md never see. */
function onlyInClaude(claude: string, agents: string): number {
  const shared = lineSet(agents);
  return [...lineSet(claude.replace(IMPORTS_AGENTS, ""))].filter((line) => !shared.has(line))
    .length;
}

/** Where the thread that merges this checkout is remembered. */
const mergeKey = ({ hostId, rootPath }: DocumentSource) => `merge:${hostId}:${rootPath}`;

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const { readDocument } = yield* Documents;

  /** The merge thread this checkout last started, or null once it is archived or deleted. */
  const mergeThread = Effect.fnUntraced(function* (source: DocumentSource) {
    const key = mergeKey(source);
    const id = z.string().safeParse(yield* attempt(() => bb.storage.kv.get(key))).data;
    if (id === undefined) return null;
    const thread = yield* attempt(() => bb.sdk.threads.get({ threadId: id })).pipe(
      Effect.catchIf(
        ({ cause }) => isNotFound(cause),
        () => Effect.succeed(null),
      ),
    );
    if (thread !== null && thread.archivedAt === null)
      return {
        id,
        state: ["active", "starting"].includes(thread.status)
          ? ("running" as const)
          : ("stopped" as const),
      };
    yield* attempt(() => bb.storage.kv.delete(key));
    return null;
  });

  const mergeState = Effect.fnUntraced(function* (source: DocumentSource) {
    const [claude, agents, thread] = yield* Effect.all(
      [
        readDocument({ ...source, path: "CLAUDE.md" }),
        readDocument({ ...source, path: "AGENTS.md" }),
        mergeThread(source),
      ],
      { concurrency: "unbounded" },
    );
    const lines = claude.sha256 === null ? 0 : onlyInClaude(claude.content, agents.content);
    return { lines, thread } satisfies MergeState;
  });

  const merge = Effect.fnUntraced(function* (source: DocumentSource) {
    const { lines, thread } = yield* mergeState(source);
    if (thread?.state === "running") return { threadId: thread.id };
    if (lines === 0) return yield* conflict("CLAUDE.md has nothing left to merge.");
    const { id } = yield* attempt(() =>
      bb.sdk.threads.spawn({
        projectId: source.projectId,
        environment: {
          type: "host",
          hostId: source.hostId,
          workspace: { type: "unmanaged", path: source.rootPath },
        },
        title: "Merge CLAUDE.md into AGENTS.md",
        pluginMetadata: { kind: "merge-claude-md" },
        prompt: files.read("merge-claude-md", { path: `\`${source.rootPath}\`` }),
      }),
    );
    yield* attempt(() => bb.storage.kv.set(mergeKey(source), id));
    return { threadId: id };
  });

  type Merge = ReturnType<typeof merge>;
  const merges = yield* FiberMap.make<string, Effect.Success<Merge>, Effect.Error<Merge>>();
  const start = yield* FiberMap.runtime(merges)();

  return {
    mergeState,
    /** Starts the thread that merges this checkout, or names the one already on it. */
    startMerge: (source: DocumentSource): Merge =>
      Effect.suspend(() => {
        const key = mergeKey(source);
        const running = FiberMap.getUnsafe(merges, key);
        return Fiber.join(Option.getOrElse(running, () => start(key, merge(source))));
      }),
  };
});

/** What a project's checkout still needs, and the thread that does it. */
export class Projects extends Context.Service<Projects, Effect.Success<typeof make>>()(
  "agent-instructions/server/Projects",
) {
  static readonly layer = Layer.effect(Projects, make);
}
