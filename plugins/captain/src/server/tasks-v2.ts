import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  createTasksClient,
  TASKS_DEADLINE_MS,
  TASKS_PLUGIN_ID,
  TasksError,
  type TasksClient,
} from "./tasks-client.ts";
import {
  capabilities,
  contract,
  wireName,
  type Failure,
  type Input,
  type Method,
  type Result,
} from "./tasks-v2-contract.ts";

type Host = Pick<BbPluginApi, "sdk">;
type Methods = { [M in Method]: (input: Input<M>, signal?: AbortSignal) => Promise<Result<M>> };
export type TasksClientV2 = Methods & { invalidate: () => void };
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

export function recoveryFor(error: Failure["error"]) {
  if (error.code === "wrong_team") return "pause";
  if (error.outcome === "unknown") return "reconcile";
  if (error.code === "stale_cursor") return "restart";
  return "stop";
}

function validStamp(input: Input<Method>, response: Success) {
  if ("snapshot" in response) {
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
  }
  return true;
}
type PageItem = Extract<Success, { items: unknown[] }>["items"][number];
type Bound = Pick<Input<"getTask">, "teamId" | "organizationId">;
function scoped(input: Bound | Input<"version">, item: Bound) {
  return item.teamId === input.teamId && item.organizationId === input.organizationId;
}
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
  if ("body" in item && "taskId" in input) return item.taskId === input.taskId;
  return true;
}
function matches(input: Input<Method>, response: Success) {
  if (!validStamp(input, response)) return false;
  if ("items" in response) return response.items.every((item) => matchesItem(input, item));
  if ("threadId" in input && "threadId" in response && input.threadId !== response.threadId)
    return false;
  if ("comment" in response && "taskId" in input) {
    return (
      response.comment.taskId === input.taskId &&
      (!("id" in input) || response.comment.id === input.id) &&
      (!("commentId" in input) || response.comment.id === input.commentId)
    );
  }
  return matchesTask(input, response);
}
function matchesTask(input: Input<Method>, response: Success) {
  if (!("teamId" in input)) return true;
  if ("task" in response) {
    const task = response.task;
    return (
      scoped(input, task) &&
      (!("taskId" in input) || task.id === input.taskId) &&
      (!("taskKey" in input) || task.key === input.taskKey) &&
      (!("id" in input) || task.id === input.id) &&
      (!("status" in input) || task.status === input.status)
    );
  }
  return true;
}
function contradictory(error: Failure["error"], write: boolean) {
  if (error.code === "unknown_outcome") return !write || error.outcome !== "unknown";
  return !write && error.outcome === "unknown";
}

async function send(bb: Host, method: Method, input: Input<Method>, outer: AbortSignal) {
  const { output, write } = contract[method];
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), TASKS_DEADLINE_MS);
  const signal = AbortSignal.any([outer, deadline.signal]);
  let submitted = false;
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    submitted = true;
    const attempt = async () => {
      const raw = await Promise.race([
        aborted,
        bb.sdk.plugins.callRpc({
          pluginId: TASKS_PLUGIN_ID,
          method: wireName(method),
          input: input as never,
          signal,
          outputSchema: z.unknown(),
        }),
      ]);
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
    if (write || result.ok || method === "version") return result;
    const { code, retryAfterMs } = result.error;
    if (
      !["warming", "offline", "rate_limited", "unavailable"].includes(code) ||
      retryAfterMs === null
    )
      return result;
    const delay = retryAfterMs + 50 + Math.floor(Math.random() * 100);
    // Leave room for a complete 8 s wrapper response inside the same deadline.
    if (Date.now() - start + delay + 8000 > TASKS_DEADLINE_MS) return result;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        aborted,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, delay);
        }),
      ]);
      signal.throwIfAborted();
      return await attempt();
    } finally {
      clearTimeout(timeout);
    }
  } catch (cause) {
    const code = deadline.signal.aborted
      ? "timeout"
      : signal.aborted
        ? "aborted"
        : write
          ? "unknown_outcome"
          : "unavailable";
    return failed(code, method + " failed: " + code, write && submitted, cause);
  } finally {
    clearTimeout(timer);
  }
}

// One instance per mode lifetime. Invalidate on reconnect, reload or mode change.
function nativeClient(bb: Host): TasksClientV2 {
  let lifetime = new AbortController();
  let generation: string | undefined;
  let ready = false;
  let blocked: Method | undefined;
  let pending: Promise<Result<"version">> | undefined;
  function reset(fault?: Method) {
    blocked = fault;
    pending = undefined;
    const old = lifetime;
    lifetime = new AbortController();
    generation = undefined;
    ready = false;
    old.abort();
  }
  async function negotiate(signal: AbortSignal) {
    const version = await send(bb, "version", {}, signal);
    if (signal.aborted) return failed("aborted", "Negotiation canceled");
    if (!version.ok) {
      reset(blocked);
      return version;
    }
    const advertised = new Set("capabilities" in version ? version.capabilities : []);
    if (
      !("major" in version) ||
      version.major !== 2 ||
      !capabilities.every((c) => advertised.has(c))
    ) {
      reset(blocked);
      return failed(
        "incompatible",
        "Require Tasks 2 with " + capabilities.join(", ") + "; observed " + JSON.stringify(version),
      );
    }
    ready = true;
    return version;
  }
  async function handshake(outer?: AbortSignal) {
    if (!pending) {
      const current = negotiate(lifetime.signal);
      pending = current;
      void current.finally(() => {
        if (pending === current) pending = undefined;
      });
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
  async function dispatch(method: Method, input: Input<Method>, signal: AbortSignal) {
    const result = await send(bb, method, input, signal);
    if (signal.aborted)
      return !result.ok && result.error.code === "aborted"
        ? result
        : failed("aborted", "Superseded", contract[method].write);
    if (!result.ok) {
      if (
        ["timeout", "invalid_response", "incompatible", "unavailable", "unknown_outcome"].includes(
          result.error.code,
        )
      )
        reset(blocked ?? method);
      return result;
    }
    if ("snapshot" in result) {
      const next = result.snapshot.generation;
      if (generation !== undefined && next !== generation) {
        reset(blocked);
        return failed("incompatible", "Tasks generation changed; renegotiate");
      }
      generation = next;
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
  return { ...methods, invalidate: () => reset() };
}

export function selectTasksClient(bb: Host, mode?: "v1", deadlineMs?: number): TasksClient;
export function selectTasksClient(bb: Host, mode: "v2"): TasksClientV2;
export function selectTasksClient(bb: Host, mode: "v1" | "v2" = "v1", deadlineMs?: number) {
  switch (mode) {
    case "v1":
      return createTasksClient(bb, deadlineMs);
    case "v2":
      return nativeClient(bb);
    default:
      throw new Error("Unsupported Tasks mode");
  }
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
