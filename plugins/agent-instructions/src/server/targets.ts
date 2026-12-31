import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Context, Effect, Layer } from "effect";
import type { Conditions } from "../core/rules.ts";
import type { Target, Targets as TargetList } from "../core/targets.ts";
import { attempt, PluginApi, within } from "./plugin-api.ts";

const MODELS_TIMEOUT = "15 seconds";

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;

  /** The machine and workspace path of the thread that ran a command. */
  const callerEnvironment = Effect.fnUntraced(function* (threadId: string | undefined) {
    if (threadId === undefined) return undefined;
    const { environmentId } = yield* attempt(() => bb.sdk.threads.get({ threadId }));
    if (!environmentId) return undefined;
    const { hostId, path } = yield* attempt(() => bb.sdk.environments.get({ environmentId }));
    return { hostId, path: path ?? undefined };
  });

  return {
    /** Everything a rule can be scoped to. */
    list: Effect.map(
      Effect.all(
        [
          attempt(() => bb.sdk.hosts.list()),
          attempt(() => bb.sdk.providers.list()),
          attempt(() => bb.sdk.projects.list()),
        ],
        { concurrency: "unbounded" },
      ),
      toTargets,
    ),

    models: ({ provider }: { provider: string }) =>
      attempt((signal) => bb.sdk.providers.models({ providerId: provider, signal })).pipe(
        within(MODELS_TIMEOUT, "Listing models"),
        Effect.map(({ models }) => ({
          models: models.map(({ model, displayName }) => ({ id: model, name: displayName })),
        })),
      ),

    callerEnvironment,
  };
});

type Listed<K extends "hosts" | "providers" | "projects"> = Awaited<
  ReturnType<BbPluginApi["sdk"][K]["list"]>
>;

const toTargets = ([hosts, providers, projects]: [
  Listed<"hosts">,
  Listed<"providers">,
  Listed<"projects">,
]): TargetList => ({
  hosts: hosts.map(({ id, name, status, kind, os }) => ({
    id,
    name,
    connected: status === "connected",
    kind,
    os,
  })),
  providers: providers.map(({ id, displayName }) => ({ id, name: displayName })),
  projects: projects.map(({ id, name }) => ({ id, name })),
});

/** The machines, agents and projects bb knows now. */
export class Targets extends Context.Service<Targets, Effect.Success<typeof make>>()(
  "agent-instructions/server/Targets",
) {
  static readonly layer = Layer.effect(Targets, make);
}

const names = (ids: readonly string[], known: readonly Target[]) =>
  ids.map((id) => known.find((target) => target.id === id)?.name ?? id).join(" or ");

/** `host Dev Mac · provider Codex`, or `always` for an unscoped rule. */
export function describeConditions(when: Conditions, targets: TargetList): string {
  const parts = [
    when.hosts.length > 0 && `host ${names(when.hosts, targets.hosts)}`,
    when.providers.length > 0 && `provider ${names(when.providers, targets.providers)}`,
    when.models.length > 0 && `model ${when.models.join(" or ")}`,
    when.projects.length > 0 && `project ${names(when.projects, targets.projects)}`,
  ].filter((part) => part !== false);
  return parts.length > 0 ? parts.join(" · ") : "always";
}
