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
  const subscribers = new Map<string, Set<string>>();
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
      if (!store.installation(org)) continue;
      for (const pluginId of subscribers.get(org) ?? []) {
        void Promise.resolve()
          .then(() =>
            bb.sdk.plugins.callRpc({
              pluginId,
              method: "linearDataChanged",
              input: { changes },
              outputSchema: z.unknown(),
              signal: AbortSignal.timeout(5000),
            }),
          )
          .catch(() => bb.log.debug("Linear change notification missed"));
      }
    }
  }
  return {
    subscribe(org: string, plugin: string) {
      const set = subscribers.get(org) ?? new Set<string>();
      set.add(plugin);
      subscribers.set(org, set);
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
