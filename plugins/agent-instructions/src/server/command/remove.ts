import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import type { AgentInstructionsContext } from "../lib/context.ts";

export function remove(ctx: AgentInstructionsContext) {
  return cliCommand({
    summary: "Delete an instruction rule; it can be restored from Recently deleted",
    positionals: [{ name: "id", description: "Rule id from `list`", required: true }],
    async run({ positionals }) {
      await ctx.store.reloadFromDisk("disk");
      const previous = ctx.store.rulesState().rules.find((rule) => rule.id === positionals.id);
      if (!previous) {
        throw new PluginCliError(`No rule ${positionals.id}`, { code: "unknown_rule" });
      }
      const { outcome } = await ctx.store.changeRule({ op: "delete", previous });
      if (outcome === "conflict") {
        throw new PluginCliError(`${positionals.id} changed while it was being removed`, {
          code: "conflict",
          hint: "Run the command again.",
        });
      }
      return { exitCode: 0, stdout: `Removed ${positionals.id}\n` };
    },
  });
}
