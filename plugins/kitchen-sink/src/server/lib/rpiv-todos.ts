// Adapted from https://github.com/ZhenHuangLab/bb-rpiv-todo-renderer (MIT).
// License: ../../app/rpiv-todo/LICENSE.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  rpivTodoContract,
  RPIV_TODO_CHANNEL,
  RPIV_TODO_EXPAND_SETTING,
} from "../../shared/rpiv-todo.ts";
import type { TodoSnapshot } from "../../shared/rpiv-todo.ts";
import { TODO_TEXT_MAX_LENGTH, type Task, type TaskState } from "../../shared/rpiv-todo-types.ts";
import { replayTodoArgs } from "./rpiv-todo-replay.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 40;
const READ_TIMEOUT_MS = 10_000;
const EVENT_TYPES = ["item/completed", "system/operation"] as const;
type Event = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];

export function todoArgsFromEvent(row: Event): Record<string, unknown> | null {
  if (row.type !== "item/completed") return null;
  const item = row.data.item;
  if (item.type !== "toolCall" || item.tool !== "todo" || item.status !== "completed" || item.error)
    return null;
  if (typeof item.result === "string" && item.result.trimStart().startsWith("Error:")) return null;
  if (
    item.result &&
    typeof item.result === "object" &&
    "isError" in item.result &&
    item.result.isError === true
  )
    return null;
  return item.arguments ?? null;
}

/** `state` after `rows`: each todo call replayed, and a completed context clear empties it. */
function replayRows(state: TaskState, rows: readonly Event[]): TaskState {
  let next = state;
  for (const row of rows) {
    const cleared =
      row.type === "system/operation" &&
      row.data.operation === "context_clear" &&
      row.data.status === "completed";
    const args = cleared ? null : todoArgsFromEvent(row);
    if (cleared) next = { tasks: [], nextId: 1 };
    else if (args) next = replayTodoArgs([args], next);
  }
  return next;
}

/** Whether `page` begins with the cached cursor event, so the cached state still applies. */
function startsAt(page: readonly Event[], anchor: { seq: number; id: string }): boolean {
  const first = page[0];
  return first?.id === anchor.id && first.seq === anchor.seq;
}

export function itemsFromTasks(tasks: readonly Task[]): TodoSnapshot["items"] {
  const items: TodoSnapshot["items"] = [];
  for (const task of tasks) {
    if (task.status === "deleted") continue;
    const text = task.subject.trim().slice(0, TODO_TEXT_MAX_LENGTH);
    if (!text) continue;
    const activeForm = task.activeForm?.trim().slice(0, TODO_TEXT_MAX_LENGTH);
    items.push({
      id: String(task.id),
      text,
      status: task.status,
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return items;
}

/** Only server-stored events are needed; sleeping checkout hosts are never queried. */
export function createTodoReader(bb: BbPluginApi) {
  const cache = new Map<string, { state: TaskState; cursor?: { seq: number; id: string } }>();
  const inFlight = new Map<string, { promise: Promise<TodoSnapshot>; dirty: boolean }>();
  function remember(threadId: string, state: TaskState, cursor?: { seq: number; id: string }) {
    cache.delete(threadId);
    cache.set(threadId, { state, cursor });
    if (cache.size > 64) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }
  async function read(threadId: string, callerSignal?: AbortSignal): Promise<TodoSnapshot> {
    const previous = cache.get(threadId);
    let state = previous?.state ?? { tasks: [], nextId: 1 };
    let cursor = previous?.cursor;
    let truncated = true;
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    // A warm read re-reads the cursor event as the first row of its first page:
    // editing a message can delete/reuse sequence numbers, so identity (not
    // just the latest sequence) must match before reusing the cached state.
    // One `events.list` call both validates the anchor and fetches new events.
    let anchor = cursor;
    for (let i = 0; i < MAX_PAGES; i++) {
      const afterSeq = anchor ? anchor.seq - 1 : cursor?.seq;
      let page = await bb.sdk.threads.events.list({
        threadId,
        types: EVENT_TYPES,
        order: "asc",
        limit: PAGE_SIZE,
        ...(afterSeq !== undefined && afterSeq > 0 ? { afterSeq } : {}),
        signal,
      });
      const fullPage = page.length >= PAGE_SIZE;
      if (anchor) {
        if (!startsAt(page, anchor)) {
          // History was rewritten: rebuild from the start.
          state = { tasks: [], nextId: 1 };
          cursor = undefined;
          anchor = undefined;
          cache.delete(threadId);
          i--;
          continue;
        }
        anchor = undefined;
        page = page.slice(1);
      }
      state = replayRows(state, page);
      const last = page.at(-1);
      if (last) cursor = { seq: last.seq, id: last.id };
      // Keep validated progress even if a subsequent page exceeds the deadline.
      remember(threadId, state, cursor);
      if (!fullPage) {
        truncated = false;
        break;
      }
    }
    return { items: itemsFromTasks(state.tasks), truncated };
  }
  return {
    read(threadId: string, signal?: AbortSignal) {
      const current = inFlight.get(threadId);
      if (current) {
        // The caller may be reacting to a mutation after our last page read.
        current.dirty = true;
        return current.promise;
      }
      const entry = {
        dirty: false,
        promise: Promise.resolve<TodoSnapshot>({ items: [], truncated: false }),
      };
      entry.promise = (async () => {
        let snapshot: TodoSnapshot;
        let attempts = 0;
        do {
          entry.dirty = false;
          snapshot = await read(threadId, signal);
          attempts++;
        } while (entry.dirty && attempts < 2);
        return entry.dirty ? { ...snapshot, truncated: true } : snapshot;
      })().finally(() => inFlight.delete(threadId));
      inFlight.set(threadId, entry);
      return entry.promise;
    },
    invalidate(threadId: string) {
      const current = inFlight.get(threadId);
      if (current) current.dirty = true;
    },
  };
}

export function registerRpivTodos(bb: BbPluginApi): void {
  const reader = createTodoReader(bb);
  bb.settings.define({
    [RPIV_TODO_EXPAND_SETTING]: {
      type: "boolean",
      label: "Expand RPIV tasks",
      description: "Show the expanded task list when you open a thread.",
      default: true,
    },
  });
  bb.rpc.register(rpivTodoContract, {
    getRpivTodos: ({ threadId }, context) => reader.read(threadId, context?.experimental_signal),
  });
  const publish = ({ thread }: { thread: { id: string } }) => {
    // A settling turn may race the last page of an already-running read.
    reader.invalidate(thread.id);
    bb.realtime.publish(RPIV_TODO_CHANNEL, { threadId: thread.id });
  };
  bb.events.on("thread.active", publish);
  bb.events.on("thread.idle", publish);
  bb.events.on("thread.failed", publish);
}
