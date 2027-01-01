import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Clock, Context, Effect, Layer } from "effect";
import type { View } from "../shared/contract.ts";
import { Gcloud, type GcloudFailed, MACHINE, type Vm } from "./gcloud.ts";
import { ask, BbFailed, readThreads } from "./threads.ts";

const MINUTE = 60_000;
/** From Google's "running" to bb's own connection. Later than this, something is wrong. */
const CONNECT_MS = 5 * MINUTE;
const RETRY_SLEEP_MS = 5 * MINUTE;

const OFF: ReadonlySet<string> = new Set(["TERMINATED", "STOPPED", "SUSPENDED"]);
const TURNING_ON: ReadonlySet<string> = new Set(["PENDING", "PROVISIONING", "STAGING"]);
const TURNING_OFF: ReadonlySet<string> = new Set([
  "STOPPING",
  "PENDING_STOP",
  "SUSPENDING",
  "DEPROVISIONING",
]);

/** What is known only here, and only until a restart. Google and bb can be asked again. */
interface Memory {
  vm: Vm | null;
  askedAt: number;
  /** Google's answer to a question from before a start or a stop is old news. */
  question: number;
  /** The start or the stop under way. There is never more than one. */
  doing: "wake" | "sleep" | null;
  failed: NonNullable<View["problem"]> | null;
  /** Google can't be asked. */
  checkFailed: string | null;
  use: View["use"];
  retrySleepAt: number;
}

/** How long Google's last answer will do. */
function keepFor(vm: Vm | null, isConnected: boolean, isLooking: boolean): number {
  if (vm === null) return MINUTE;
  if (isConnected && vm.status === "RUNNING") return Infinity;
  // It sleeps. Only someone at Google's console can change that, which leaves it running unseen.
  if (!isConnected && OFF.has(vm.status)) return (isLooking ? 5 : 30) * MINUTE;
  return MINUTE / 2;
}

function stateOf(
  { vm, doing, checkFailed }: Memory,
  isConnected: boolean,
  now: number,
): View["state"] {
  if (doing) return doing === "wake" ? "waking" : "sleeping";
  if (vm === null) return isConnected ? "awake" : checkFailed === null ? "checking" : "unknown";
  if (OFF.has(vm.status)) return "asleep";
  if (TURNING_OFF.has(vm.status)) return "sleeping";
  if (TURNING_ON.has(vm.status)) return "waking";
  if (isConnected) return "awake";
  return now < (vm.startedAt ?? 0) + CONNECT_MS ? "waking" : "unreachable";
}

/** The machine's sleep timer and its button. */
export class DevCloud extends Context.Service<
  DevCloud,
  {
    /** One turn of the sleep timer, due every minute. */
    readonly tick: Effect.Effect<void, BbFailed | GcloudFailed>;
    /** A turn began in this environment, on whichever machine it is. */
    readonly threadStarted: (environmentId: string | null) => Effect.Effect<void, BbFailed>;
    readonly view: Effect.Effect<View, BbFailed>;
    readonly check: Effect.Effect<View, BbFailed>;
    readonly wake: Effect.Effect<View, BbFailed>;
  }
>()("dev-cloud/server/DevCloud") {
  static readonly layer = (bb: BbPluginApi, readIdleMinutes: () => Promise<number>) =>
    Layer.effect(
      DevCloud,
      Effect.gen(function* () {
        const gcloud = yield* Gcloud;
        const scope = yield* Effect.scope;
        const memory: Memory = {
          vm: null,
          askedAt: -Infinity,
          question: 0,
          doing: null,
          failed: null,
          checkFailed: null,
          use: null,
          retrySleepAt: 0,
        };
        const idleMs = ask(readIdleMinutes).pipe(Effect.map((minutes) => minutes * MINUTE));

        /**
         * Since when nothing runs, kept in bb's database so that a restart goes on
         * counting. Null while something runs, which makes the next look at a quiet
         * machine begin the hour.
         */
        const idleSince = {
          get: (hostId: string) =>
            ask(() => bb.storage.kv.get<number | null>(`idle-since:${hostId}`)).pipe(
              Effect.map((since) => since ?? null),
            ),
          set: (hostId: string, since: number | null) =>
            ask(() => bb.storage.kv.set(`idle-since:${hostId}`, since)),
        };
        /** A start of the machine begins the hour too, whoever started it. */
        const sleepsAt = (since: number, ms: number) =>
          Math.max(since, memory.vm?.startedAt ?? 0) + ms;

        const findHost = Effect.gen(function* () {
          const hosts = yield* ask((signal) => bb.sdk.hosts.list({ signal }));
          const [host, other] = hosts.filter(({ name }) => name === MACHINE);
          if (host && !other) return { id: host.id, isConnected: host.status === "connected" };
          const message = `bb has ${host ? "two machines" : "no machine"} named ${MACHINE}`;
          return yield* new BbFailed({ message });
        });

        const askGoogle = Effect.gen(function* () {
          const question = ++memory.question;
          memory.askedAt = yield* Clock.currentTimeMillis;
          const vm = yield* gcloud.describe.pipe(
            Effect.tapError(({ message }) =>
              Effect.sync(() => {
                if (question === memory.question) memory.checkFailed = message;
              }),
            ),
          );
          if (question === memory.question) {
            memory.vm = vm;
            memory.checkFailed = null;
          }
          return vm;
        });
        const askGoogleIfOld = Effect.fnUntraced(function* (isLooking: boolean) {
          const { isConnected } = yield* findHost;
          const age = (yield* Clock.currentTimeMillis) - memory.askedAt;
          if (memory.doing || age < keepFor(memory.vm, isConnected, isLooking)) return;
          yield* askGoogle.pipe(Effect.ignore);
        });

        /** Looks at the threads, and keeps the count. Null while something runs. */
        const countIdle = Effect.fnUntraced(function* (hostId: string) {
          const { use, restedAt } = yield* readThreads(bb.sdk, hostId).pipe(
            Effect.tapError(() => Effect.sync(() => void (memory.use = "unread"))),
          );
          const before = yield* idleSince.get(hostId);
          const now = yield* Clock.currentTimeMillis;
          const since = use === "idle" ? Math.max(before ?? now, restedAt) : null;
          if (since !== before) yield* idleSince.set(hostId, since);
          memory.use = use;
          return since;
        });

        /** Starts or stops it. What went wrong is kept, for the button to say. */
        const change = (doing: "wake" | "sleep", action: Effect.Effect<void, GcloudFailed>) =>
          Effect.gen(function* () {
            memory.failed = null;
            yield* action;
            const startedAt = yield* Clock.currentTimeMillis;
            memory.question++;
            memory.vm =
              doing === "wake"
                ? { status: "RUNNING", startedAt }
                : { status: "TERMINATED", startedAt: null };
          }).pipe(
            Effect.catch(({ message }) =>
              Effect.gen(function* () {
                memory.failed = { doing, message };
                yield* Effect.logWarning(`Couldn’t ${doing} it: ${message}`);
                // It may have worked all the same, such as when the answer came too late.
                yield* askGoogle.pipe(Effect.ignore);
              }),
            ),
            Effect.ensuring(Effect.sync(() => void (memory.doing = null))),
          );

        const sleepIfStillIdle = Effect.fnUntraced(function* (hostId: string, ms: number) {
          const now = yield* Clock.currentTimeMillis;
          memory.retrySleepAt = now + RETRY_SLEEP_MS;
          const { status, startedAt } = yield* askGoogle.pipe(
            Effect.tapError(({ message }) =>
              Effect.sync(() => void (memory.failed = { doing: "sleep", message })),
            ),
          );
          if (status !== "RUNNING" || startedAt === null) return;
          // Google's answer takes a second or two, so the threads are the last thing to look at.
          const since = yield* countIdle(hostId);
          if (since === null || now < sleepsAt(since, ms) || memory.doing) return;
          memory.doing = "sleep";
          yield* Effect.logInfo("Nothing has run on it for long enough, so it goes to sleep");
          yield* change("sleep", gcloud.stop);
        });

        const view = Effect.gen(function* () {
          const host = yield* findHost;
          const ms = yield* idleMs;
          const since = yield* idleSince.get(host.id);
          const now = yield* Clock.currentTimeMillis;
          const { use, failed, checkFailed, retrySleepAt } = memory;
          const state = stateOf(memory, host.isConnected, now);
          const isOn = state === "awake" || state === "unreachable";
          const due = isOn && use === "idle" && since !== null ? sleepsAt(since, ms) : null;
          const isLate = due !== null && due <= now;
          const stillMatters =
            failed?.doing === "wake" ? state === "asleep" : failed !== null && isLate;
          return {
            state,
            use,
            sleepsAt: isLate && failed ? Math.max(due, retrySleepAt) : due,
            problem: stillMatters
              ? failed
              : checkFailed !== null && state !== "awake"
                ? { doing: "check" as const, message: checkFailed }
                : null,
          } satisfies View;
        });

        return {
          tick: Effect.gen(function* () {
            const { id } = yield* findHost;
            const ms = yield* idleMs;
            yield* askGoogleIfOld(false);
            if (memory.doing || (memory.vm && OFF.has(memory.vm.status))) return;
            const since = yield* countIdle(id);
            const now = yield* Clock.currentTimeMillis;
            if (since === null || now < sleepsAt(since, ms) || now < memory.retrySleepAt) return;
            yield* sleepIfStillIdle(id, ms);
          }),
          threadStarted: Effect.fnUntraced(function* (environmentId) {
            if (environmentId === null) return;
            const { hostId } = yield* ask((signal) =>
              bb.sdk.environments.get({ environmentId, signal }),
            );
            if (hostId === (yield* findHost).id) yield* idleSince.set(hostId, null);
          }),
          view: askGoogleIfOld(true).pipe(
            Effect.ignore,
            Effect.forkIn(scope),
            Effect.andThen(view),
          ),
          check: askGoogle.pipe(Effect.ignore, Effect.andThen(view)),
          wake: Effect.gen(function* () {
            const { state } = yield* view;
            // No yield between this look and the mark, so a second press finds the mark.
            if (state === "asleep" && memory.doing === null) {
              memory.doing = "wake";
              yield* change("wake", gcloud.start).pipe(Effect.forkIn(scope));
            }
            return yield* view;
          }),
        };
      }),
    );
}
