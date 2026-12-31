/**
 * The plugin's RPCs. Logic lives in the service modules, shared with the CLI;
 * this maps it onto the contract, holds each call to its maintenance policy,
 * and keeps the watched reads fresh.
 */
import type { ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { captainContract, crewOfTag, crewTag } from "../contract/rpc.ts";
import { adoptFromMenu, adoptOptions, crewOf } from "./adopt.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { startCaptain } from "./commands/new.ts";
import { call, toItsEnd } from "./effects.ts";
import { leased } from "./locks.ts";
import type { Policy } from "./maintenance.ts";
import { captainActiveTasks, captainTasks, createPrimaryHost, driveFiles } from "./overview.ts";
import { createNeedsYouCounts, crewRead, crewRoster } from "./queue.ts";
import { askHandlers } from "./rpc/asks.ts";
import { createCrewAccess, type CrewAccess } from "./rpc/crew.ts";
import {
  answer,
  liveCaptain,
  refusalAsResult,
  type Handlers,
  type RpcName,
} from "./rpc/handlers.ts";
import { routineHandlers } from "./rpc/routines.ts";
import { settingsHandlers } from "./rpc/settings.ts";
import { registerEvents, registerWatches, type WatchTimes } from "./rpc/watches.ts";
import type { Runtime } from "./runtime.ts";

export function registerRpc(
  deps: CommandDeps,
  { entry, service }: Pick<Runtime, "entry" | "service">,
  times: WatchTimes = {},
): void {
  const crew = createCrewAccess(deps);
  const handlers: Handlers = {
    ...routineHandlers(deps),
    ...settingsHandlers(deps),
    ...askHandlers(deps),
    ...crewHandlers(deps, crew),
  };
  const registered = Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => {
      const policy = rpcPolicies[name as RpcName];
      return [
        name,
        (...args: never[]) => {
          const work = answer(() => (handler as (...args: never[]) => unknown)(...args)).pipe(
            leased(() => deps.store.admit(policy)),
          );
          // A write that has begun runs to its end, even while the plugin unloads.
          return entry(policy === "allow" ? work : toItsEnd(work));
        },
      ];
    }),
  );
  deps.bb.rpc.register(
    captainContract,
    registered as ExperimentalPluginRpcHandlersWithContext<typeof captainContract>,
  );
  registerWatches(deps, crew, service, times);
  registerEvents(deps, crew, entry);
}

/** RPCs over a Captain's crew, tasks and Drive, and the ones that start or adopt a thread. */
function crewHandlers(deps: CommandDeps, crew: CrewAccess) {
  const needsYouCount = createNeedsYouCounts(deps, crew.read);
  const primaryHost = createPrimaryHost(deps);
  return {
    tasks: ({ captainId }) => {
      liveCaptain(deps, captainId);
      return captainTasks(deps, captainId, crew.read(captainId));
    },
    activeTasks: ({ captainId }) => {
      liveCaptain(deps, captainId);
      return captainActiveTasks(deps, captainId, crew.read(captainId));
    },
    crew: ({ captainId }) => {
      liveCaptain(deps, captainId);
      return Effect.map(
        crewRead(deps, captainId, crew.read(captainId)),
        ({ items, sessions, secretSteps }) => ({
          items,
          ...(sessions.length === 0 ? {} : { sessions }),
          ...(secretSteps.length === 0 ? {} : { secretSteps }),
        }),
      );
    },
    crewRoster: ({ captainId }) =>
      crewRoster(deps, liveCaptain(deps, captainId), crew.read(captainId)),
    drive: ({ captainId }) => {
      liveCaptain(deps, captainId);
      return driveFiles(deps, primaryHost, captainId);
    },
    needsYou: ({ keys }) =>
      Effect.map(
        Effect.forEach(
          new Set(keys),
          (id) => Effect.map(needsYouCount(id), (count) => [id, count] as const),
          { concurrency: "unbounded" },
        ),
        (counts) => Object.fromEntries(counts),
      ),
    crewOf: ({ keys }) => crewOf(deps, keys),
    adoptOptions: ({ threadId }) => adoptOptions(deps, threadId),
    adopt: (input) =>
      adoptFromMenu(deps, input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            crew.changed(input.captainId);
            deps.bb.rpc.experimental_invalidate([
              crewTag(input.captainId),
              crewOfTag(input.threadId),
            ]);
          }),
        ),
        refusalAsResult,
      ),
    newCaptain: ({ name, repos }) =>
      call(() => startCaptain(deps, { name, repos })).pipe(
        Effect.map((started) => {
          if (!started.ok) return started;
          const { threadId, state, warnings } = started.captain;
          return { ok: true as const, threadId, state, warnings };
        }),
        refusalAsResult,
      ),
  } satisfies Partial<Handlers>;
}

/** What each call may do during maintenance; anything not named here may always run. */
const POLICIES: Partial<Record<RpcName, Policy>> = {
  itemImageResult: "record",
  resolveAsk: "record",
  shipReady: "record",
  finishSteps: "record",
  dismiss: "record",
  continueCrew: "freeze",
  reopenBrowser: "freeze",
  retryObligation: "freeze",
  newCaptain: "freeze",
  adopt: "freeze",
  routineAction: "freeze",
  saveRoutine: "freeze",
};

export const rpcPolicies = Object.fromEntries(
  (Object.keys(captainContract) as RpcName[]).map((name) => [name, POLICIES[name] ?? "allow"]),
) as Record<RpcName, Policy>;
