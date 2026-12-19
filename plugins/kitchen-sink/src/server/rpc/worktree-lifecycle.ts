import type { z } from "zod";
import {
  recordScriptTerminalInputSchema,
  recordScriptTerminalOutputSchema,
} from "../../shared/worktree-lifecycle.ts";
import type { KitchenSinkContext } from "../lib/context.ts";
import { createWorktreeLifecycleStore } from "../lib/worktree-lifecycle-store.ts";

export const recordScriptTerminalContract = {
  experimental_description:
    "Record a terminal launched for a project script so stopOnSettle can close it when the thread settles.",
  input: recordScriptTerminalInputSchema,
  output: recordScriptTerminalOutputSchema,
};

export async function recordScriptTerminal(
  { bb }: KitchenSinkContext,
  input: z.output<typeof recordScriptTerminalContract.input>,
): Promise<z.input<typeof recordScriptTerminalContract.output>> {
  const store = createWorktreeLifecycleStore(bb);
  store.recordTerminal({
    terminalId: input.terminalId,
    threadId: input.threadId,
    scriptId: input.scriptId,
    stopOnSettle: input.stopOnSettle,
  });
  return { recorded: true };
}
