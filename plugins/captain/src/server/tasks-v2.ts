import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { httpStatus, sleep } from "./deadline.ts";
import { TASKS_DEADLINE_MS, TASKS_PLUGIN_ID, TasksError } from "./tasks-client.ts";
import {
  capabilities,
  type optionalCapabilities,
  contract,
  wireName,
  type Failure,
  type Input,
  type Method,
  type Result,
} from "./tasks-v2-contract.ts";

type Host = Pick<BbPluginApi, "sdk">;
type Wire = { bb: Host; deadlineMs: number };
type Methods = { [M in Method]: (input: Input<M>, signal?: AbortSignal) => Promise<Result<M>> };
export type TasksClientV2 = Methods & {
  supports: (
    capability: (typeof optionalCapabilities)[number],
    signal?: AbortSignal,
  ) => Promise<boolean>;
  invalidate: () => void;
  /** How long Linear asked bb to wait before the next call for this organization, in ms. */
  limitedMs: (organizationId: string) => number;
  onFailure?: (listen: (error: Failure["error"], input: unknown) => void) => () => void;
  onReset?: (listen: () => void) => () => void;
};
type Code = Failure["error"]["code"];
type Success = Exclude<Result<Method>, Failure>;

function failed(code: Code, message: string, unknown = false, cause?: unknown): Failure {
  const result: Failure = {
    ok: false,
    error: { code, message, retryAfterMs: null, outcome: unknown ? "unknown" : "no_write" },
  };
  // Keep diagnostics local and out of the wire envelope.
  Object.defineProperty(result, "cause", {
    value: new TasksError(message, { cause, timedOut: code === "timeout" }),
  });
  return result;
}

/**
 * What this client knows about a failure beyond its wire code: the Tasks plugin
 * is not installed, not running, not set to Linear or another version than
 * Captain needs, or it restarted since the last call.
 */
type Fault = "missing" | "stopped" | "not_linear" | "version" | "restarted";
const faults = new WeakMap<object, Fault>();
/** The fault behind a failure's error, which `unwrap` keeps as a `TasksError`'s cause. */
export const faultOf = (error: unknown): Fault | undefined =>
  typeof error === "object" && error !== null ? faults.get(error) : undefined;

function faulted(fault: Fault, failure: Failure): Failure {
  faults.set(failure.error, fault);
  return failure;
}

/**
 * bb refused the call itself: the plugin is not installed, or it is disabled or
 * failed to start. bb looks the plugin up before it runs anything, so nothing was written.
 */
function pluginGone(cause: unknown): Fault | undefined {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (code === "plugin_not_found") return "missing";
  return code === "plugin_not_running" ? "stopped" : undefined;
}

function isMissingRpc(result: Failure): boolean {
  const raw =
    "cause" in result && result.cause instanceof TasksError ? result.cause.cause : undefined;
  return (
    httpStatus(raw) === 404 ||
    (typeof raw === "object" &&
      raw !== null &&
      "code" in raw &&
      (raw.code === "unknown_method" || raw.code === "plugin_not_found")) ||
    (raw instanceof Error && /\bmissing\b/iu.test(raw.message))
  );
}

export function recoveryFor(error: Failure["error"]) {
  if (error.code === "wrong_team") return "pause";
  if (error.outcome === "unknown") return "reconcile";
  return error.code === "stale_cursor" ? "restart" : "stop";
}

function validStamp(input: Input<Method>, response: Success) {
  if (!("snapshot" in response)) return true;
  const stamp = response.snapshot;
  if (
    "consistency" in input &&
    input.consistency === "fresh" &&
    (!stamp.complete || stamp.freshness !== "current")
  )
    return false;
  if (
    "items" in response &&
    (("limit" in input && response.items.length > input.limit) ||
      (response.truncated && (stamp.complete || response.nextCursor !== null)))
  )
    return false;
  return true;
}
type PageItem = Extract<Success, { items: unknown[] }>["items"][number];
type Bound = Pick<Input<"getTask">, "teamId" | "organizationId">;
const scoped = (input: Bound | Input<"version">, item: Bound) =>
  item.teamId === input.teamId && item.organizationId === input.organizationId;
function matchesItem(input: Input<Method>, item: PageItem) {
  if ("status" in item && "filter" in input) {
    const f = input.filter;
    if (!scoped(input, item)) return false;
    if (f.kind === "children") return item.parentId === f.parentTaskId;
    return f.statuses.includes(item.status) && (f.kind === "team" || f.taskIds.includes(item.id));
  }
  if ("task" in item && "threadIds" in input)
    return (
      scoped(input, item.task) &&
      (!item.parentTask || scoped(input, item.parentTask)) &&
      input.threadIds.includes(item.threadId)
    );
  return !("body" in item && "taskId" in input) || item.taskId === input.taskId;
}
const fieldMatch = (
  input: Record<string, unknown>,
  target: Record<string, unknown>,
  pairs: readonly (readonly [string, string])[],
) => pairs.every(([k, f]) => input[k] === undefined || target[f] === input[k]);

function matches(input: Input<Method>, response: Success) {
  if (!validStamp(input, response)) return false;
  if ("items" in response) return response.items.every((item) => matchesItem(input, item));
  if ("threadId" in input && "threadId" in response && input.threadId !== response.threadId)
    return false;
  const raw = input as Record<string, unknown>;
  if ("comment" in response && "taskId" in input) {
    return (
      response.comment.taskId === input.taskId &&
      fieldMatch(raw, response.comment, [
        ["id", "id"],
        ["commentId", "id"],
      ])
    );
  }
  if (!("teamId" in input) || !("task" in response)) return true;
  return (
    scoped(input, response.task) &&
    fieldMatch(raw, response.task, [
      ["taskId", "id"],
      ["taskKey", "key"],
      ["id", "id"],
      ["status", "status"],
    ])
  );
}
const contradictory = (error: Failure["error"], write: boolean) =>
  error.code === "unknown_outcome"
    ? !write || error.outcome !== "unknown"
    : !write && error.outcome === "unknown";

function transportCode(timedOut: boolean, aborted: boolean, write: boolean): Code {
  if (timedOut) return "timeout";
  if (aborted) return "aborted";
  return write ? "unknown_outcome" : "unavailable";
}

async function send(
  { bb, deadlineMs }: Wire,
  method: Method,
  input: Input<Method>,
  outer: AbortSignal,
) {
  const { output, write } = contract[method];
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  const signal = AbortSignal.any([outer, deadline.signal]);
  let onAbort = () => {};
  let submitted = false;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason as Error);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => undefined);
    submitted = true;
    const attempt = async () => {
      const rpc = bb.sdk.plugins.callRpc({
        pluginId: TASKS_PLUGIN_ID,
        method: wireName(method),
        input: input as never,
        signal,
        outputSchema: z.unknown(),
      });
      rpc.catch(() => undefined);
      const raw = await Promise.race([aborted, rpc]);
      signal.throwIfAborted();
      const parsed = output.safeParse(raw);
      if (
        !parsed.success ||
        (parsed.data.ok ? !matches(input, parsed.data) : contradictory(parsed.data.error, write))
      ) {
        return failed("invalid_response", method + " returned invalid data", write, parsed.error);
      }
      return parsed.data;
    };
    const start = Date.now();
    const result = await attempt();
    if (write || result.ok || method === "version" || method === "watchChanges") return result;
    const { code, retryAfterMs } = result.error;
    if (!["warming", "offline", "unavailable"].includes(code) || retryAfterMs === null)
      return result;
    const delay = retryAfterMs + 50 + Math.floor(Math.random() * 100);
    // Reserve at least half the shared deadline for the second read.
    if (Date.now() - start + delay > deadlineMs / 2) return result;
    await sleep(delay, signal);
    signal.throwIfAborted();
    return await attempt();
  } catch (cause) {
    const gone = pluginGone(cause);
    if (gone !== undefined) {
      const message = `the Tasks plugin (scott-tasks) is ${gone === "missing" ? "not installed" : "not running"}`;
      return faulted(gone, failed("unavailable", message, false, cause));
    }
    const code = transportCode(deadline.signal.aborted, signal.aborted, write);
    return failed(code, method + " failed: " + code, write && submitted, cause);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** The typed `scott-tasks` client. One instance per plugin lifetime; invalidate it on reload. */
export function selectTasksClient(
  bb: Host,
  _contract: "v2",
  deadlineMs: number = TASKS_DEADLINE_MS,
): TasksClientV2 {
  const wire = { bb, deadlineMs };
  let lifetime = new AbortController();
  let generation: string | undefined;
  let ready = false;
  let advertised = new Set<string>();
  let blockedGeneration: string | undefined;
  let blocked: Method | undefined;
  const limitedUntil = new Map<string, number>();
  let pending: Promise<Result<"version">> | undefined;
  const failureListeners = new Set<(error: Failure["error"], input: unknown) => void>();
  const resetListeners = new Set<() => void>();
  function reset(fault?: Method) {
    blocked = fault;
    if (fault === undefined) blockedGeneration = undefined;
    pending = undefined;
    const old = lifetime;
    lifetime = new AbortController();
    generation = undefined;
    advertised.clear();
    ready = false;
    old.abort();
    for (const listen of resetListeners) listen();
  }
  async function negotiate(signal: AbortSignal) {
    const version = await send(wire, "version", {}, signal);
    if (signal.aborted) return failed("aborted", "Negotiation canceled");
    if (!version.ok) {
      reset(blocked);
      const old = version.error.code === "incompatible" || isMissingRpc(version);
      return old && faultOf(version.error) === undefined ? faulted("version", version) : version;
    }
    advertised = new Set("capabilities" in version ? version.capabilities : []);
    if (
      !("major" in version) ||
      version.major !== 2 ||
      !capabilities.every((c) => advertised.has(c))
    ) {
      reset(blocked);
      if ("major" in version && version.major === 1)
        return faulted("not_linear", failed("incompatible", "Tasks is not set to Linear"));
      return faulted(
        "version",
        failed(
          "incompatible",
          "Require Tasks 2 with " +
            capabilities.join(", ") +
            "; observed " +
            JSON.stringify(version),
        ),
      );
    }
    ready = true;
    return version;
  }
  async function handshake(outer?: AbortSignal) {
    if (!pending) {
      const current = negotiate(lifetime.signal);
      pending = current;
      const clear = () => {
        if (pending === current) pending = undefined;
      };
      void current.then(clear, clear);
    }
    if (!outer) return pending;
    // Each waiter may leave without aborting negotiation for other callers.
    let cancel!: () => void;
    const canceled = new Promise<Failure>((resolve) => {
      cancel = () => resolve(failed("aborted", "Negotiation canceled"));
      outer.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([pending, canceled]);
    } finally {
      outer.removeEventListener("abort", cancel);
    }
  }
  async function call(
    method: Method,
    raw: Input<Method>,
    outer?: AbortSignal,
  ): Promise<Result<Method>> {
    const parsed = contract[method].input.safeParse(raw);
    if (!parsed.success)
      return failed("invalid_input", method + " invalid input", false, parsed.error);
    const signal = outer ? AbortSignal.any([outer, lifetime.signal]) : lifetime.signal;
    if (signal.aborted) return failed("aborted", "Canceled before submission");
    if (blocked && contract[method].write)
      return failed("incompatible", wireName(blocked) + " failed; reconnect before writing");
    if (!ready || pending || method === "version") {
      const version = await handshake(outer);
      if (!version.ok || method === "version") return version;
    }
    return dispatch(method, parsed.data, signal);
  }
  function noteLimit(input: Input<Method>, { code, retryAfterMs }: Failure["error"]) {
    if (code === "rate_limited" && retryAfterMs !== null && "organizationId" in input)
      limitedUntil.set(input.organizationId, Date.now() + retryAfterMs);
  }
  function handleFailure(method: Method, result: Failure) {
    const local = Object.hasOwn(result, "cause");
    const { code } = result.error;
    const gone = faultOf(result.error) !== undefined;
    if (local && code === "unavailable" && !gone && isMissingRpc(result)) {
      faulted("version", result);
      blockedGeneration ??= generation;
      reset(blocked ?? method);
    } else if (
      code === "incompatible" ||
      (local && (code === "invalid_response" || code === "unavailable"))
    ) {
      reset(blocked);
    }
  }
  async function dispatch(method: Method, input: Input<Method>, signal: AbortSignal) {
    const result = await send(wire, method, input, signal);
    if (signal.aborted)
      return !result.ok && result.error.code === "aborted"
        ? result
        : failed("aborted", "Superseded", contract[method].write);
    if (!result.ok) {
      noteLimit(input, result.error);
      for (const listen of failureListeners) listen(result.error, input);
      handleFailure(method, result);
      return result;
    }
    if ("snapshot" in result) {
      const next = result.snapshot.generation;
      if (generation !== undefined && next !== generation) {
        reset();
        return faulted(
          "restarted",
          failed("incompatible", "Tasks generation changed; renegotiate"),
        );
      }
      if (blocked !== undefined && blockedGeneration !== undefined && next !== blockedGeneration) {
        blocked = undefined;
        blockedGeneration = undefined;
      }
      generation = next;
    }
    if (blocked === method) {
      blocked = undefined;
      blockedGeneration = undefined;
    }
    return result;
  }
  // The same method selects both schemas and the wire name.
  const methods = Object.fromEntries(
    Object.keys(contract).map((name) => [
      name,
      (input: Input<Method>, signal?: AbortSignal) => call(name as Method, input, signal),
    ]),
  ) as Methods;
  return {
    ...methods,
    async supports(capability, signal) {
      if (signal?.aborted) return false;
      if ((!ready || pending) && !(await handshake(signal)).ok) return false;
      return advertised.has(capability);
    },
    invalidate: () => reset(),
    limitedMs: (organizationId) =>
      Math.max(0, (limitedUntil.get(organizationId) ?? 0) - Date.now()),
    onFailure: (listen) => {
      failureListeners.add(listen);
      return () => {
        failureListeners.delete(listen);
      };
    },
    onReset: (listen) => {
      resetListeners.add(listen);
      return () => {
        resetListeners.delete(listen);
      };
    },
  };
}

// Keep the single-page RPC exact. Evidence consumers discard the entire run on a gap.
type Page<T> = {
  ok: true;
  items: T[];
  nextCursor: Input<"listTasks">["cursor"] | null;
  truncated: boolean;
  snapshot: Extract<Success, { items: unknown[] }>["snapshot"];
};
export async function collectEvidence<T>(
  read: (cursor: Input<"listTasks">["cursor"]) => Promise<Page<T> | Failure>,
): Promise<{ ok: true; items: T[] } | Failure> {
  const first = await collectOnce(read);
  return !first.ok && first.error.code === "stale_cursor" ? collectOnce(read) : first;
}
async function collectOnce<T>(
  read: (cursor: Input<"listTasks">["cursor"]) => Promise<Page<T> | Failure>,
): Promise<{ ok: true; items: T[] } | Failure> {
  const items: T[] = [];
  let cursor: Input<"listTasks">["cursor"];
  let stamp: Page<T>["snapshot"] | undefined;
  const seen = new Set<string>();
  while (true) {
    const page = await read(cursor);
    if (!page.ok) {
      if (page.error.code === "stale_cursor") break;
      return page;
    }
    const next = page.snapshot;
    if (!next.complete || next.freshness !== "current" || page.truncated)
      return failed("invalid_response", "Incomplete evidence");
    if (stamp && (stamp.revision !== next.revision || stamp.generation !== next.generation)) break;
    stamp = next;
    items.push(...page.items);
    if (page.nextCursor === null) return { ok: true, items };
    if (!page.nextCursor || seen.has(page.nextCursor))
      return failed("invalid_response", "Invalid continuation");
    cursor = page.nextCursor;
    seen.add(cursor);
  }
  return failed("stale_cursor", "Evidence incomplete after restart");
}
