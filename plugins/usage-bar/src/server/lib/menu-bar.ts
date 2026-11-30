import { sep } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Data, Effect, FiberSet, Schedule } from "effect";
import { z } from "zod";
import { menuHostContract, menuHostSignals } from "../../shared/host-contract.ts";
import { type AntigravityReader, createAntigravityReader } from "./antigravity.ts";
import {
  type AntigravityBilling,
  type BillingClient,
  createBillingClient,
} from "./antigravity-billing.ts";
import { type CloudSpend, type CloudSpendReader, createCloudSpendReader } from "./cloud-spend.ts";
import { createMenuState } from "./menu-state.ts";
import type { MenuProvider } from "./pool.ts";
import { POOL_PLUGIN_ID, createSourceReader } from "./sources.ts";

/** Reading the pool is a local store read; quota itself moves on proxied traffic. */
const POLL_MS = 15_000;
/** The first render on a Mac compiles the helper, which can take a minute. */
const RENDER_TIMEOUT_MS = 5 * 60_000;
/** Billing exports update a few times a day, so spend is read at most every 30 minutes. */
const SPEND_MS = 30 * 60_000;
/** Refresh reads spend again at most once a minute. */
const SPEND_REFRESH_MS = 60_000;
/** One spend read, token and query together. */
const SPEND_TIMEOUT_MS = 30_000;
/** Refresh asks Account Pooler about a few accounts at a time. */
const REFRESH_CONCURRENCY = 4;

/** A bb SDK call that rejected, or that did not answer within one poll. */
class SdkError extends Data.TaggedError("SdkError")<{ readonly cause: unknown }> {}

const sdkCall = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new SdkError({ cause }) });

/**
 * Share one read until it settles, and wait at most one poll for it. An SDK read
 * can ignore its signal, so a read that outlives its callers keeps the slot: later
 * polls join it instead of stacking hung reads.
 */
function singleFlight<A>(read: () => Promise<A>): Effect.Effect<A, SdkError> {
  let pending: Promise<A> | null = null;
  return sdkCall(
    () =>
      (pending ??= read().finally(() => {
        pending = null;
      })),
  ).pipe(
    Effect.timeoutOrElse({
      duration: POLL_MS,
      orElse: () => Effect.fail(new SdkError({ cause: new Error(`No answer in ${POLL_MS} ms`) })),
    }),
  );
}

/** Whether a connected host can draw the menu bar. */
function canDraw(hostIds: string[], unsupported: Set<string>): boolean {
  return hostIds.some((hostId) => !unsupported.has(hostId));
}

/**
 * Antigravity into the menu state. A poll answers from the reader's cache and
 * starts a background read when stale, which publishes when it lands; Refresh
 * waits for a fresh one. Polls run agy only while a Mac that can draw the menu
 * is connected (`hosts.drawable`). The reader never rejects and its probe is bounded,
 * but the wait here is bounded too, so a stuck agy never holds Refresh or shutdown.
 */
function antigravityPublisher(
  read: AntigravityReader,
  signal: AbortSignal,
  set: (provider: MenuProvider | null) => void,
  hosts: { drawable: boolean },
) {
  const publish = (provider: MenuProvider | null) => {
    if (!signal.aborted) set(provider);
  };
  return (refresh: boolean) =>
    refresh || hosts.drawable
      ? Effect.promise(() => read(signal, refresh, publish)).pipe(
          Effect.timeout(POLL_MS),
          Effect.match({ onSuccess: publish, onFailure: () => {} }),
        )
      : Effect.void;
}

/**
 * The Antigravity plugin's Google Cloud billing setting into the menu state. It is a
 * local RPC, so polls read it alongside quota while a Mac can draw the menu, and a
 * timeout keeps the last value. The menu's toggle writes it, then reads back what
 * the setting really is, so a refused change keeps showing the old state.
 */
function billingPublisher(
  billing: BillingClient,
  signal: AbortSignal,
  set: (next: AntigravityBilling | null) => void,
  hosts: { drawable: boolean },
  log: BbPluginApi["log"],
) {
  const read = singleFlight(() => billing.get(signal));
  const publish = (refresh: boolean) =>
    refresh || hosts.drawable
      ? read.pipe(Effect.match({ onSuccess: set, onFailure: () => {} }))
      : Effect.void;
  const toggle = (enabled: boolean) =>
    sdkCall((signal) => billing.set(enabled, signal)).pipe(
      Effect.timeout(POLL_MS),
      Effect.match({
        onSuccess: set,
        onFailure: (error) =>
          log.warn(
            `usage-bar: turning Antigravity Google Cloud billing ${enabled ? "on" : "off"} failed: ${String(error instanceof SdkError ? error.cause : error)}`,
          ),
      }),
      Effect.andThen(publish(true)),
    );
  return { publish, toggle };
}

/** Where spend comes from: the export table setting, and the reader that queries it. */
export type CloudSpendSource = { read: CloudSpendReader; table: () => Promise<string> };

/**
 * Google Cloud spend for the project Antigravity bills into the menu state. It never
 * blocks a poll or Refresh: callers fork it, and it reads at most every 30 minutes
 * (a minute on Refresh) while a Mac can draw the menu. A failed read keeps the last
 * reading, marked stale; with none, the section stays hidden.
 */
export function cloudSpendPublisher(
  source: CloudSpendSource,
  signal: AbortSignal,
  menu: {
    readonly billing: { project: string } | null;
    setCloudSpend(next: (CloudSpend & { error: string | null }) | null): void;
  },
  hosts: { drawable: boolean },
  log: BbPluginApi["log"],
  now = Date.now,
) {
  let key = "";
  let last: CloudSpend | null = null;
  let at = Number.NEGATIVE_INFINITY;
  let reading = false;
  let reported = "";
  const read = async (refresh: boolean) => {
    if (reading || (!refresh && !hosts.drawable)) return;
    const table = (await source.table()).trim();
    const billed = menu.billing?.project || null;
    if (!table || !billed) {
      key = "";
      last = null;
      menu.setCloudSpend(null);
      return;
    }
    const next = `${table}\n${billed}`;
    if (next !== key) {
      key = next;
      last = null;
      at = Number.NEGATIVE_INFINITY;
    }
    if (now() - at < (refresh ? SPEND_REFRESH_MS : SPEND_MS)) return;
    reading = true;
    try {
      const spend = await source.read({
        table,
        project: billed,
        signal: AbortSignal.any([signal, AbortSignal.timeout(SPEND_TIMEOUT_MS)]),
      });
      if (signal.aborted || key !== next) return;
      last = spend;
      reported = "";
      menu.setCloudSpend({ ...spend, error: null });
    } catch (error) {
      if (signal.aborted || key !== next) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== reported) {
        reported = message;
        log.warn(`usage-bar: reading Google Cloud spend failed: ${message}`);
      }
      menu.setCloudSpend(
        last
          ? { ...last, error: "Couldn't refresh Google Cloud spend. Showing the last reading." }
          : null,
      );
    } finally {
      at = now();
      reading = false;
    }
  };
  return (refresh: boolean) => Effect.promise(() => read(refresh).catch(() => {}));
}

/**
 * Read quota for the lifetime of the background service and push the menu to
 * every connected host. Each Mac's host entry draws it in that Mac's menu bar,
 * so the items appear on the Mac you use even when the bb server runs elsewhere.
 */
export const menuBar = Effect.fn("menuBar")(function* (
  bb: BbPluginApi,
  readAntigravity: AntigravityReader = createAntigravityReader(undefined, undefined, bb.log),
  billing: BillingClient = createBillingClient(bb),
  spend: CloudSpendSource = { read: createCloudSpendReader(), table: async () => "" },
) {
  // Dev bb instances auto-install workspace plugins and would each draw duplicate items.
  if (
    bb.server.experimental_dataDir.split(sep).includes(".bb-dev") &&
    process.env.BB_USAGE_BAR_ANY_INSTANCE !== "1"
  ) {
    bb.log.info("usage-bar: dev bb instances do not draw the menu bar; idling.");
    return yield* Effect.never;
  }

  const fibers = yield* FiberSet.make();
  const run = yield* FiberSet.runtime(fibers)();
  const runPromise = yield* FiberSet.runtimePromise(fibers)();
  // Released before the fiber set, so plain reads see shutdown before their callers stop.
  const { signal } = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort()),
  );

  const client = bb.hosts.experimental_client({
    contract: menuHostContract,
    experimental_signals: menuHostSignals,
  });
  let refreshing = false;
  let hostIds: string[] = [];
  /** Hosts whose entry answered that it cannot draw a menu bar. */
  const unsupported = new Set<string>();
  const problems = new Map<string, string>();
  /** One render in flight per host; a newer menu waits for it, then goes out. */
  const inFlight = new Set<string>();
  const pending = new Set<string>();
  /**
   * Whether a connected Mac can draw the menu, so background agy reads have a reader.
   * False until the first host list arrives, so agy never runs while `hosts.list`
   * has not yet answered. A later failed list keeps the last answer.
   */
  const hosts = { drawable: false };

  const draw = (hostId: string) =>
    sdkCall((signal) =>
      client.call(
        "render",
        { snapshot: state.snapshot(), refreshing },
        { hostId, signal, timeoutMs: RENDER_TIMEOUT_MS },
      ),
    ).pipe(
      Effect.match({
        onSuccess: (result) => {
          if (result.status === "unsupported") {
            unsupported.add(hostId);
            hosts.drawable = canDraw(hostIds, unsupported);
          }
          const problem = result.status === "needs-configuration" ? result.message : undefined;
          if (problem !== undefined && problems.get(hostId) !== problem) {
            bb.log.warn(`usage-bar: host ${hostId}: ${problem}`);
            // Other Macs keep drawing, so mark the plugin instead of stopping the service.
            bb.status.needsConfiguration(`Host ${hostId}: ${problem}`);
          }
          if (problem === undefined) problems.delete(hostId);
          else problems.set(hostId, problem);
        },
        onFailure: (error) =>
          bb.log.debug(`usage-bar: render on host ${hostId} failed: ${String(error.cause)}`),
      }),
    );
  const renderOn = (hostId: string) => {
    if (inFlight.has(hostId)) {
      pending.add(hostId);
      return;
    }
    inFlight.add(hostId);
    run(
      draw(hostId).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inFlight.delete(hostId);
            if (pending.delete(hostId) && !signal.aborted) renderOn(hostId);
          }),
        ),
      ),
    );
  };
  const render = () => {
    for (const hostId of hostIds) if (!unsupported.has(hostId)) renderOn(hostId);
  };
  const listHosts = singleFlight(() => bb.sdk.hosts.list({ signal })).pipe(
    Effect.match({
      onSuccess: (list) => {
        hostIds = list.filter((host) => host.status === "connected").map((host) => host.id);
        hosts.drawable = canDraw(hostIds, unsupported);
      },
      onFailure: (error) => bb.log.debug(`usage-bar: listing hosts failed: ${String(error.cause)}`),
    }),
  );

  const state = createMenuState(signal, render);
  const readSource = createSourceReader(bb);
  const pollRead = singleFlight(() => readSource(signal, false));
  const refreshRead = singleFlight(() => readSource(signal, true));

  const publishAntigravity = antigravityPublisher(
    readAntigravity,
    signal,
    state.setAntigravity,
    hosts,
  );
  const publishSource = (refresh: boolean) =>
    Effect.promise(() =>
      state.publish(() => runPromise(refresh ? refreshRead : pollRead), refresh),
    );
  const { publish: publishBilling, toggle: setBilling } = billingPublisher(
    billing,
    signal,
    state.setBilling,
    hosts,
    bb.log,
  );
  const publishSpend = cloudSpendPublisher(spend, signal, state, hosts, bb.log);
  const publish = (refresh: boolean) =>
    Effect.all([publishSource(refresh), publishAntigravity(refresh), publishBilling(refresh)], {
      concurrency: "unbounded",
      discard: true,
    });

  const refreshPool = Effect.suspend(() => {
    const source = state.source;
    if (source?.kind !== "pool") return Effect.void;
    const accounts = source.providers
      .flatMap((provider) => provider.accounts)
      .filter((account) => account.status !== "disabled");
    // Each account settles on its own, and Refresh waits at most one poll for the slowest.
    return Effect.forEach(
      accounts,
      (account) =>
        sdkCall((signal) =>
          bb.sdk.plugins.callRpc({
            pluginId: source.poolPluginId ?? POOL_PLUGIN_ID,
            method: "account.refreshUsage",
            input: { accountId: account.id },
            outputSchema: z.unknown(),
            signal,
          }),
        ).pipe(Effect.ignore),
      { concurrency: REFRESH_CONCURRENCY, discard: true },
    ).pipe(Effect.timeout(POLL_MS), Effect.ignore);
  });
  const refreshAll = Effect.suspend(() => {
    if (refreshing) return Effect.void;
    refreshing = true;
    render();
    // The setting is local and changes only by a write, so Refresh re-reads it without waiting.
    run(publishBilling(true).pipe(Effect.andThen(publishSpend(true))));
    // Antigravity does not go through Account Pooler, so it refreshes alongside it.
    return Effect.all(
      [refreshPool.pipe(Effect.andThen(publishSource(true))), publishAntigravity(true)],
      {
        concurrency: "unbounded",
        discard: true,
      },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          refreshing = false;
          render();
        }),
      ),
    );
  });

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      client.experimental_onSignal("menu", ({ payload }) => {
        run(
          payload.type === "refresh"
            ? refreshAll
            : payload.type === "setBilling"
              ? setBilling(payload.enabled)
              : publish(false),
        );
      }),
    ),
    (stopSignals) => Effect.sync(stopSignals),
  );

  yield* listHosts;
  yield* publish(false);
  return yield* Effect.schedule(
    Effect.gen(function* () {
      yield* listHosts;
      // Unchanged quota publishes nothing, so render here too: a host that just
      // connected or restarted its worker gets the menu, and each host skips
      // redrawing what it already shows.
      render();
      yield* publish(false);
      // Throttled inside, and forked so a slow query never delays the poll.
      run(publishSpend(false));
    }),
    Schedule.spaced(POLL_MS),
  );
}, Effect.scoped);
