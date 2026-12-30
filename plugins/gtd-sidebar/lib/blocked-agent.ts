import { instructionFiles } from "@bb-plugins/instructions";
import { cliCommand, type BbPluginApi } from "@get-bb/plugin-sdk";
import * as z from "zod";
import { BLOCKED_REASON_MAX, plainLine } from "./blocked-line.ts";
import type { BlockedMarks } from "./blocked-marks.ts";

export const MARK_BLOCKED = "mark_blocked";

const files = instructionFiles(import.meta.url);
const THREADS_PAGE = 200;

/** The one way into Blocked. bb names the calling thread, so a thread can mark only itself. */
export function registerMarkBlocked(bb: BbPluginApi, marks: BlockedMarks): void {
  bb.agents.registerTool({
    ...files.tool(MARK_BLOCKED),
    name: MARK_BLOCKED,
    parameters: z.object({
      reason: z
        .string()
        .max(BLOCKED_REASON_MAX)
        .describe("What you are blocked on, in one plain line."),
    }),
    // Antigravity lists unmarked tools only behind a search, which an agent about to stop won't run.
    experimental_alwaysListed: true,
    presentation: {
      label: { pending: "Updating blocked mark", completed: "Updated blocked mark" },
    },
    async execute({ reason }, { threadId, signal }) {
      const line = plainLine(reason);
      if (line === "") return marks.clear([threadId]) ? "No longer blocked." : "Was not blocked.";
      return (await marks.mark(threadId, line, signal))
        ? `Blocked once this turn ends: ${line}`
        : "Not marked: the blocked mark was changed after this call.";
    },
  });
}

/** `bb gtd-sidebar blocked` */
export const blockedCommand = (bb: BbPluginApi, marks: BlockedMarks) =>
  cliCommand({
    summary: "List the threads that marked themselves blocked, with their reasons.",
    async run() {
      const rows = marks.list();
      const lines: string[] = [];
      for (let start = 0; start < rows.length; start += THREADS_PAGE) {
        const page = rows.slice(start, start + THREADS_PAGE);
        const threads = await bb.sdk.threads.list({
          threadIds: page.map(({ threadId }) => threadId),
          includeHidden: true,
          limit: THREADS_PAGE,
        });
        const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
        for (const { threadId, reason } of page)
          lines.push(
            `${threadId}  ${plainLine(titles.get(threadId) ?? "") || "Untitled"}: ${reason}`,
          );
      }
      return { exitCode: 0, stdout: `${lines.join("\n") || "No blocked threads."}\n` };
    },
  });
