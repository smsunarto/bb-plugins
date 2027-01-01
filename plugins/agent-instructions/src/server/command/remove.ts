import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";

export const remove = (run: Run) =>
  cliCommand({
    summary: "Delete an instruction rule; it can be restored from Recently deleted",
    positionals: [{ name: "id", description: "Rule id from `list`", required: true }],
    run: ({ positionals: { id } }) =>
      run(
        Effect.gen(function* () {
          const store = yield* SourceStore;
          yield* store.reload;
          const previous = store.source.rulesState().rules.find((rule) => rule.id === id);
          if (!previous)
            return yield* Effect.fail(
              new PluginCliError(`No rule ${id}`, { code: "unknown_rule" }),
            );
          const { outcome } = yield* store.changeRule({ op: "delete", previous });
          if (outcome === "conflict")
            return yield* Effect.fail(
              new PluginCliError(`${id} changed while it was being removed`, {
                code: "conflict",
                hint: "Run the command again.",
              }),
            );
          return { exitCode: 0, stdout: `Removed ${id}\n` };
        }),
      ),
  });
