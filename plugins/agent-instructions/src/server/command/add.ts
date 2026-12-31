import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { newRuleId, ruleSchema, type Rule } from "../../core/rules.ts";
import type { Target } from "../../core/targets.ts";
import { attempt, PluginApi } from "../plugin-api.ts";
import type { Run } from "../services.ts";
import { SourceStore } from "../source/store.ts";
import { describeConditions, Targets } from "../targets.ts";

type Noun = "host" | "provider" | "project";

const scope = (noun: string) =>
  ({
    type: "string",
    repeatable: true,
    split: ",",
    description: `Only for this ${noun}: an id, a name, or "here" for the calling thread's`,
    placeholder: noun,
  }) as const;

/** The calling thread's own host, provider, and project, for `here`. */
const here = Effect.fnUntraced(function* (threadId: string | undefined) {
  if (!threadId)
    return yield* Effect.fail(
      new PluginCliError('"here" only works inside a bb thread', { code: "no_thread" }),
    );
  const bb = yield* PluginApi;
  const thread = yield* attempt(() => bb.sdk.threads.get({ threadId }));
  const environment = yield* (yield* Targets).callerEnvironment(threadId);
  return { host: environment?.hostId, provider: thread.providerId, project: thread.projectId };
});

/** The target one `--host`, `--provider` or `--project` value names. */
const resolveOne = Effect.fnUntraced(function* (
  noun: Noun,
  value: string,
  known: readonly Target[],
  threadId: string | undefined,
) {
  const byId = known.find(({ id }) => id === value);
  const named = known.filter(({ name }) => name.toLowerCase() === value.toLowerCase());
  if (value !== "here" && byId === undefined && named.length > 1)
    return yield* Effect.fail(
      new PluginCliError(`${named.length} ${noun}s are named "${value}"`, {
        code: `ambiguous_${noun}`,
        hint: `Pass an id: ${named.map(({ id }) => id).join(", ")}`,
      }),
    );
  const id = value === "here" ? (yield* here(threadId))[noun] : (byId ?? named[0])?.id;
  if (!id)
    return yield* Effect.fail(
      new PluginCliError(`Unknown ${noun} "${value}"`, {
        code: `unknown_${noun}`,
        hint: `Known: ${known.map((target) => `${target.name} (${target.id})`).join(", ")}`,
      }),
    );
  return id;
});

const resolveAll = (
  noun: Noun,
  values: readonly string[] = [],
  known: readonly Target[],
  threadId: string | undefined,
) =>
  Effect.map(
    Effect.forEach(values, (value) => resolveOne(noun, value, known, threadId)),
    (ids) => [...new Set(ids)],
  );

export const add = (run: Run) =>
  cliCommand({
    summary:
      "Add a global or scoped BB instruction rule (keep repo-only guidance in that repo's AGENTS.md or .agents/skills/)",
    positionals: [
      { name: "text", description: "The instructions", required: true, variadic: true },
    ],
    options: {
      name: { type: "string", description: "A label for the rule", placeholder: "label" },
      host: scope("host"),
      provider: scope("provider"),
      project: scope("project"),
      model: {
        type: "string",
        repeatable: true,
        split: ",",
        description:
          "Only for this model family, such as opus or sol, or one model id, such as claude-opus-5-6",
        placeholder: "model",
      },
    },
    run: ({ positionals, options }, { threadId }) =>
      run(
        Effect.gen(function* () {
          const pattern = options.model?.find((entry) => entry.includes("*"));
          if (pattern !== undefined)
            return yield* Effect.fail(
              new PluginCliError(`"${pattern}" is a pattern`, {
                code: "model_pattern",
                hint: "Name a model family, such as opus, or one model id, such as claude-opus-5-6",
              }),
            );
          const store = yield* SourceStore;
          const targets = yield* (yield* Targets).list;
          const { hosts, providers, projects } = targets;
          const rule: Rule = ruleSchema.parse({
            id: newRuleId(),
            name: options.name ?? "",
            enabled: true,
            instructions: positionals.text.join(" "),
            when: {
              hosts: yield* resolveAll("host", options.host, hosts, threadId),
              providers: yield* resolveAll("provider", options.provider, providers, threadId),
              models: options.model ?? [],
              projects: yield* resolveAll("project", options.project, projects, threadId),
            },
          });
          yield* store.addRule(rule);
          return {
            exitCode: 0,
            stdout: `Added ${rule.id}, when ${describeConditions(rule.when, targets)}\n`,
          };
        }),
      ),
  });
