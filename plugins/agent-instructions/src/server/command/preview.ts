import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { compose, MAX_INSTRUCTIONS_LENGTH } from "../../core/rules.ts";
import type { Run } from "../services.ts";
import { Sessions } from "../sessions.ts";
import { SourceStore } from "../source/store.ts";
import { describeConditions, Targets } from "../targets.ts";

export const preview = (run: Run) =>
  cliCommand({
    summary: "Print the instructions these rules give a thread's agent right now",
    options: {
      thread: {
        type: "string",
        description: "Thread id. Defaults to the calling thread",
        placeholder: "id",
      },
    },
    run: ({ options }, cli) =>
      run(
        Effect.gen(function* () {
          const threadId = options.thread ?? cli.threadId;
          if (!threadId)
            return yield* Effect.fail(
              new PluginCliError("Pass --thread or run inside a bb thread", { code: "no_thread" }),
            );
          const session = (yield* Sessions).last(threadId);
          if (!session)
            return yield* Effect.fail(
              new PluginCliError(`No agent session seen for ${threadId} since this plugin loaded`, {
                code: "no_session",
                hint: "Send the thread a message, then retry.",
              }),
            );
          const store = yield* SourceStore;
          yield* store.reload;
          const conditions = describeConditions(
            {
              hosts: session.host === null ? [] : [session.host.id],
              providers: [session.provider.id],
              models: [session.provider.model],
              projects: [session.project.id],
            },
            yield* (yield* Targets).list,
          );
          const header = session.host === null ? `no host · ${conditions}` : conditions;
          const text = compose(store.source.rulesState().rules, session);
          if (text === null) return { exitCode: 0, stdout: `${header}\n\n(no rule matches)\n` };
          // bb cuts a plugin's instructions here, so show only what the agent gets.
          const delivered = text.slice(0, MAX_INSTRUCTIONS_LENGTH);
          const cut =
            text.length > MAX_INSTRUCTIONS_LENGTH
              ? `\n\n(truncated: the agent gets ${MAX_INSTRUCTIONS_LENGTH} of ${text.length} characters)`
              : "";
          return { exitCode: 0, stdout: `${header}\n\n${delivered}${cut}\n` };
        }),
      ),
  });
