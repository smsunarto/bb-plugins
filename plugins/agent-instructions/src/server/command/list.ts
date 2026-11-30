import { blockOf } from "../../shared/block.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { AgentInstructionsContext } from "../lib/context.ts";
import { describeConditions, loadTargets } from "../lib/targets.ts";

export function list(ctx: AgentInstructionsContext) {
  return cliCommand({
    summary: "List the instruction rules in the order they are applied",
    options: { json: { type: "boolean", description: "Print the rules as JSON" } },
    async run({ options }) {
      await ctx.store.reloadFromDisk("disk");
      const { rules, blocked, readOnly } = ctx.store.rulesState();
      // Rules are still served while publishing is blocked; say so beside them.
      const note = blocked === undefined ? {} : { stderr: `Blocked: ${blocked}\n` };
      if (options.json) {
        const body = { rules, ...blockOf({ blocked, readOnly }) };
        return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, ...note };
      }
      if (rules.length === 0) return { exitCode: 0, stdout: "No rules yet\n", ...note };
      const targets = await loadTargets(ctx.bb);
      const lines = rules.map((rule) => {
        const title = rule.name.trim() || rule.instructions.trim().split("\n")[0] || "(empty)";
        const state = rule.enabled ? "" : " [off]";
        return `${rule.id}${state}  ${title}\n  when ${describeConditions(rule.when, targets)}`;
      });
      return { exitCode: 0, stdout: `${lines.join("\n")}\n`, ...note };
    },
  });
}
