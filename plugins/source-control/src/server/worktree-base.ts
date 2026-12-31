import { instructionFiles } from "@bb-plugins/instructions";
import type { PluginAgentToolContext } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { worktreeRequest as parameters, selectWorktreeBase } from "../core/worktree-base.ts";
import type { WorkspaceValue } from "../core/change.ts";

export const WORKTREE_BASE = "source_control_worktree_base";

export function worktreeBaseTool(read: (threadId: string) => Promise<WorkspaceValue>) {
  return {
    name: WORKTREE_BASE,
    ...instructionFiles(import.meta.url).tool(WORKTREE_BASE),
    presentation: {
      label: { pending: "Checking the worktree base", completed: "Selected worktree base" },
    },
    parameters,
    async execute(request: z.infer<typeof parameters>, { threadId }: PluginAgentToolContext) {
      if (request.base) return JSON.stringify({ kind: "named", name: request.base });
      return JSON.stringify(selectWorktreeBase(request, await read(threadId)));
    },
  };
}
