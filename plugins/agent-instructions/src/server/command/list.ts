import { cliCommand } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { blockOf } from "../../core/block.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";
import { describeConditions, Targets } from "../targets.ts";

export const list = (run: Run) =>
  cliCommand({
    summary: "List the instruction rules in the order they are applied",
    options: { json: { type: "boolean", description: "Print the rules as JSON" } },
    run: ({ options }) =>
      run(
        Effect.gen(function* () {
          const store = yield* SourceStore;
          yield* store.reload;
          const { rules, blocked, readOnly } = store.source.rulesState();
          // Rules are still served while publishing is blocked; say so beside them.
          const note = blocked === undefined ? {} : { stderr: `Blocked: ${blocked}\n` };
          if (options.json) {
            const body = { rules, ...blockOf({ blocked, readOnly }) };
            return { exitCode: 0, stdout: `${JSON.stringify(body, null, 2)}\n`, ...note };
          }
          if (rules.length === 0) return { exitCode: 0, stdout: "No rules yet\n", ...note };
          const targets = yield* (yield* Targets).list;
          const lines = rules.map((rule) => {
            const title = rule.name.trim() || rule.instructions.trim().split("\n")[0] || "(empty)";
            const state = rule.enabled ? "" : " [off]";
            return `${rule.id}${state}  ${title}\n  when ${describeConditions(rule.when, targets)}`;
          });
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, ...note };
        }),
      ),
  });
