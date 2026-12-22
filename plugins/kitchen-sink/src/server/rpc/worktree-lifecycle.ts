import {
  recordScriptTerminalInputSchema,
  recordScriptTerminalOutputSchema,
} from "../../shared/worktree-lifecycle.ts";

export const recordScriptTerminalContract = {
  experimental_description:
    "Record a terminal launched for a project script so stopOnSettle can close it when the thread settles.",
  input: recordScriptTerminalInputSchema,
  output: recordScriptTerminalOutputSchema,
};
