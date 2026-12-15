import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { change } from "./data-contract.ts";
import type { NewEvent, Store } from "./store.ts";

const payload = z.object({
  data: z.object({
    id: z.string(),
    teamId: z.string().nullish(),
    issueId: z.string().nullish(),
    issue: z.object({ id: z.string(), teamId: z.string().nullish() }).nullish(),
  }),
});

/** Subscriptions are idempotent per installation and SDK caller. Renew on
 * reload of either plugin. Delivery is a hint, never a grant or a receipt.
 * The subscriber checks the linear-agent caller on linearDataChanged. */
export function dataFeed(bb: BbPluginApi, store: Store) {
  const feedEpoch = crypto.randomUUID();
  type Subscriber = { seq: number; tail: Promise<unknown> };
  const subscribers = new Map<string, Map<string, Subscriber>>();
  const pending = new Map<string, z.infer<typeof change>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  bb.onDispose(() => {
    clearTimeout(timer);
    pending.clear();
    subscribers.clear();
  });
  function flush() {
    timer = undefined;
    const batches = new Map<string, z.infer<typeof change>[]>();
    for (const item of pending.values()) {
      const batch = batches.get(item.organizationId) ?? [];
      batch.push(item);
      batches.set(item.organizationId, batch);
    }
    pending.clear();
    for (const [org, changes] of batches) {
      const listeners = subscribers.get(org);
      if (!listeners) continue;
      for (const [pluginId, listener] of listeners) {
        const seq = ++listener.seq;
        listener.tail = listener.tail
          .then(() => {
            if (!subscribers.has(org) || !store.installation(org)) return;
            return bb.sdk.plugins.callRpc({
              pluginId,
              method: "linearDataChanged",
              input: { feedEpoch, seq, changes },
              outputSchema: z.unknown(),
              signal: AbortSignal.timeout(5000),
            });
          })
          .catch(() => bb.log.debug("Linear change notification missed"));
      }
    }
  }
  return {
    subscribe(org: string, plugin: string) {
      const set = subscribers.get(org) ?? new Map<string, Subscriber>();
      if (!set.has(plugin)) set.set(plugin, { seq: 0, tail: Promise.resolve() });
      subscribers.set(org, set);
      return { feedEpoch };
    },
    append(event: NewEvent) {
      if (
        !event.organizationId ||
        !subscribers.has(event.organizationId) ||
        !change.shape.entity.safeParse(event.type).success
      )
        return;
      const body = payload.safeParse(JSON.parse(event.payload));
      if (!body.success) return;
      const d = body.data.data;
      const item = change.safeParse({
        organizationId: event.organizationId,
        teamId: d.teamId ?? d.issue?.teamId ?? null,
        entity: event.type,
        id: d.id,
        issueId: d.issueId ?? d.issue?.id ?? null,
      });
      if (!item.success) return;
      pending.set(JSON.stringify(item.data), item.data);
      timer ??= setTimeout(flush, 50);
    },
  };
}
