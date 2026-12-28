import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MODELS_TAG,
  advisorModelSchema,
  type AdvisorModel,
  type AdvisorModels,
} from "../shared/contract.ts";
import { ON_BY_DEFAULT, defaultModel } from "../shared/defaults.ts";

const KEY = "models";

/** The user's picks. Null is an agent whose advisor they turned off. */
const picksSchema = z.record(z.string(), advisorModelSchema.nullable());

export interface Models {
  all(): AdvisorModels;
  /** The advisor of the agent `providerId`, or null when it has none. */
  of(providerId: string): AdvisorModel | null;
  set(providerId: string, model: AdvisorModel | null): Promise<AdvisorModels>;
}

/** Reads the picks once, because bb configures a session synchronously. */
export async function loadModels(bb: Pick<BbPluginApi, "storage" | "rpc">): Promise<Models> {
  const stored = picksSchema.safeParse(await bb.storage.kv.get(KEY));
  let picks = new Map(Object.entries(stored.success ? stored.data : {}));
  const of = (providerId: string) => {
    const pick = picks.get(providerId);
    if (pick !== undefined) return pick;
    return ON_BY_DEFAULT.includes(providerId) ? defaultModel(providerId) : null;
  };
  const all = () => {
    const models: AdvisorModels = {};
    for (const providerId of new Set([...ON_BY_DEFAULT, ...picks.keys()])) {
      const model = of(providerId);
      if (model !== null) models[providerId] = model;
    }
    return models;
  };
  return {
    all,
    of,
    async set(providerId, model) {
      const next = new Map(picks).set(providerId, model);
      await bb.storage.kv.set(KEY, Object.fromEntries(next));
      picks = next;
      bb.rpc.experimental_invalidate([MODELS_TAG]);
      return all();
    },
  };
}
