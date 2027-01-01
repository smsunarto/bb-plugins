import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { change } from "./data-contract.ts";
import { PLUGIN_ID } from "./settings.ts";
import type { NewEvent, Store } from "./store.ts";

/** One delivery to a subscriber. A gap in `seq` means changes it was never told about. */
export interface FeedNotice {
  feedEpoch: string;
  seq: number;
  changes: z.infer<typeof change>[];
}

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
 * This plugin's own issue cache is told in process through `own`. Another
 * plugin gets the linearDataChanged RPC and checks the linear-agent caller. */
export function dataFeed(bb: BbPluginApi, store: Store, own: (notice: FeedNotice) => void) {
  const feedEpoch = crypto.randomUUID();
  type Subscriber = {
    org: string;
    pluginId: string;
    seq: number;
    pending: Map<string, z.infer<typeof change>>;
    inFlight: boolean;
    overflowed: boolean;
  };
  const subscribers = new Map<string, Map<string, Subscriber>>();
  const ready = new Set<Subscriber>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  bb.onDispose(() => {
    clearTimeout(timer);
    ready.clear();
    subscribers.clear();
  });
  async function drain(listener: Subscriber) {
    const { org, pluginId, pending } = listener;
    if (listener.inFlight) return;
    while (pending.size && subscribers.has(org)) {
      const changes = [...pending.values()];
      pending.clear();
      // Skip a sequence to force reconciliation if any hint was discarded.
      listener.seq += listener.overflowed ? 2 : 1;
      listener.overflowed = false;
      listener.inFlight = true;
      try {
        if (!store.installation(org)) return;
        const notice: FeedNotice = { feedEpoch, seq: listener.seq, changes };
        if (pluginId === PLUGIN_ID) own(notice);
        else
          await bb.sdk.plugins.callRpc({
            pluginId,
            method: "linearDataChanged",
            input: { ...notice },
            outputSchema: z.unknown(),
            signal: AbortSignal.timeout(5000),
          });
      } catch {
        bb.log.debug("Linear change notification missed");
      } finally {
        listener.inFlight = false;
      }
    }
  }
  function flush() {
    timer = undefined;
    for (const listener of ready) void drain(listener);
    ready.clear();
  }
  return {
    subscribe(org: string, plugin: string) {
      const set = subscribers.get(org) ?? new Map<string, Subscriber>();
      if (!set.has(plugin))
        set.set(plugin, {
          org,
          pluginId: plugin,
          seq: 0,
          pending: new Map(),
          inFlight: false,
          overflowed: false,
        });
      subscribers.set(org, set);
      return { feedEpoch };
    },
    append(event: NewEvent) {
      if (!event.organizationId) return;
      const listeners = subscribers.get(event.organizationId);
      if (!listeners || !change.shape.entity.safeParse(event.type).success) return;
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
      const key = JSON.stringify(item.data);
      for (const listener of listeners.values()) {
        if (listener.pending.size >= 500 && !listener.pending.has(key)) listener.overflowed = true;
        else listener.pending.set(key, item.data);
        ready.add(listener);
      }
      timer ??= setTimeout(flush, 50);
    },
  };
}
