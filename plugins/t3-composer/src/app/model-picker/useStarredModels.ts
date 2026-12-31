import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { shared } from "../window";
import { keysOf, parseStarKey, type StarsHere } from "./device-stars";
import {
  changeStarredModels,
  starKey,
  t3ComposerContract,
  type StarredModel,
  type StarredModelsChange,
} from "../../contract/starred-models";

// BB's server holds the starred models, so every device shows the same ones. This device keeps
// the last list it saw in localStorage and draws it first, before the server answers.
//
// Stars used to live only in localStorage. A device that still has such a list adds it to the
// server's once, and until that write is acknowledged the device's own list stays on show.

function sameKeys(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export interface StarredModels {
  /** `starKey(providerId, model)` of every starred model. Stable until the stars change. */
  keys: ReadonlySet<string>;
  /** In star order. Stable until the stars change. */
  models: readonly StarredModel[];
  toggle(providerId: string, model: string): void;
  /**
   * Whether `models` is the server's latest answer: read, and neither being read again nor
   * failed since. While a read is pending after an invalidation, a focus or a reconnect, the
   * stars may be out of date, so this is false until it returns.
   */
  current: boolean;
  /** Whether the stars are known: the server answered, or this device remembers some. */
  loaded: boolean;
  /** Whether the last read of the server's stars failed. */
  failed: boolean;
  /**
   * Reads the server's stars again. BB does not re-read plugin queries on window focus, so a
   * surface that needs fresh stars then, or a retry after a failure, asks for it.
   */
  refetch(): Promise<void>;
  /** Why the stars shown may differ from the server's, or null when they match it. */
  notice: string | null;
}

/**
 * The starred models and the star toggle. `enabled: false` reads nothing from the server and
 * serves this device's last list, for a surface that does not need the stars yet.
 */
export function useStarredModels(options: { enabled?: boolean } = {}): StarredModels {
  const { deviceStars } = shared;
  const local: StarsHere = useSyncExternalStore(deviceStars.watch, deviceStars.read);
  const query = useRpcQuery({
    contract: t3ComposerContract,
    method: "starredModels",
    input: null,
    enabled: options.enabled ?? true,
  });
  const change = useRpcMutation({
    contract: t3ComposerContract,
    method: "changeStarredModels",
    optimistic(input, cache) {
      cache.update("starredModels", null, (current) =>
        current ? { models: [...changeStarredModels(current.models, input)] } : current,
      );
    },
  });
  const server = query.data?.models;
  const serverKeys = useMemo(() => server && keysOf(server), [server]);

  const mutate = change.mutate;
  useEffect(() => {
    if (!serverKeys) return;
    // Once this device's stars are on the server, the server's list is the one it remembers.
    if (!local.adopted)
      deviceStars.adopt(serverKeys, (own) =>
        mutate({ add: own, remove: [] }).then(({ models }) => models),
      );
    else if (!sameKeys(serverKeys, local.keys))
      deviceStars.write({ keys: serverKeys, adopted: true });
  }, [deviceStars, serverKeys, local, mutate]);

  // Until adoption, this device's own stars show beside the server's.
  const shown = useMemo(() => {
    if (!serverKeys) return local.keys;
    if (local.adopted) return serverKeys;
    const known = new Set(serverKeys);
    return [...serverKeys, ...local.keys.filter((key) => !known.has(key))];
  }, [serverKeys, local]);

  // Keyed on the list alone, so a re-render with the same stars hands back the same values.
  const stars = useMemo(
    () => ({ keys: new Set(shown), models: shown.flatMap((key) => parseStarKey(key) ?? []) }),
    [shown],
  );

  const toggle = useCallback(
    (providerId: string, model: string) => {
      const entry = { providerId, model };
      const input: StarredModelsChange = stars.keys.has(starKey(providerId, model))
        ? { add: [], remove: [entry] }
        : { add: [entry], remove: [] };
      const current = deviceStars.read();
      // Before adoption the device's list is still its own, so the change lands there too.
      if (!current.adopted) {
        const next = changeStarredModels(
          current.keys.flatMap((key) => parseStarKey(key) ?? []),
          input,
        );
        deviceStars.write({ keys: keysOf(next), adopted: false });
      }
      // A failed write rolls its prediction back and shows through `notice`.
      mutate({ add: [...input.add], remove: [...input.remove] }).catch(() => undefined);
    },
    [deviceStars, mutate, stars.keys],
  );

  return {
    keys: stars.keys,
    models: stars.models,
    current: serverKeys !== undefined && !query.isFetching && query.error === null,
    loaded: serverKeys !== undefined || local.keys.length > 0,
    failed: query.error !== null,
    refetch: query.refetch,
    toggle,
    notice: change.error
      ? `Could not save that star: ${change.error.message}`
      : query.error && !serverKeys
        ? `${local.keys.length ? "Showing this device's stars. " : ""}BB could not be reached.`
        : null,
  };
}
