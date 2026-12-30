/**
 * The model each bb harness thread last ran on, for a bb whose thread list
 * leaves it out (before get-bb/bb#10689): the model of the thread's newest
 * turn request, which is what that change lists.
 *
 * A thread is read once and remembered; its next turn reads it again, and the
 * sidebar hears of it only when the model changed.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { modelTag } from "./rpc-contract.ts";

/** Threads read from bb at a time. */
const AT_ONCE = 4;

export function createThreadModels(bb: BbPluginApi) {
  const models = new Map<string, Promise<string | null>>();
  const fetch = async (threadId: string) => {
    const [event] = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: 1,
    });
    return event?.type === "client/turn/requested" ? event.data.execution.model : null;
  };
  const read = (threadId: string): Promise<string | null> => {
    const known = models.get(threadId);
    if (known !== undefined) return known;
    const reading = fetch(threadId);
    models.set(threadId, reading);
    // A failed read is not an answer to keep.
    reading.catch(() => {
      if (models.get(threadId) === reading) models.delete(threadId);
    });
    return reading;
  };

  bb.events.on("thread.active", async ({ thread }) => {
    const known = models.get(thread.id);
    if (known === undefined) return;
    models.delete(thread.id);
    const before = await known.catch(() => undefined);
    const now = await read(thread.id).catch(() => undefined);
    if (now !== before) bb.rpc.experimental_invalidate([modelTag(thread.id)]);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    models.delete(thread.id);
  });

  return async (threadIds: readonly string[]): Promise<Record<string, string | null>> => {
    const answers: Record<string, string | null> = {};
    const waiting = [...new Set(threadIds)];
    const work = async () => {
      for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
        // One unreadable thread leaves the others their answers.
        answers[id] = await read(id).catch(() => null);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    return answers;
  };
}
