import { useEffect } from "react";
import { useRealtimeConnectionState, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { z } from "zod";
import { untilDeadline } from "../lib/read-until-answered";
import { saveAnswer, useSavedAnswer } from "../lib/saved-answer";
import { useTimedRead } from "./use-list-gate";

type SettingValues = NonNullable<ReturnType<typeof useSettings>["values"]>;

const SAVED = "settings";
const savedValues = z.record(z.string(), z.any());

/** What Retry read, and the attempt that is out. */
interface Retried {
  attempt?: Promise<void> | undefined;
  values?: SettingValues | undefined;
}

/** bb's settings hook has no refetch, so the list and the rail share Retry here. */
const stores = new WeakMap<object, StoreApi<Retried>>();

function retriedFor(sdk: object) {
  let store = stores.get(sdk);
  if (store === undefined) stores.set(sdk, (store = createStore<Retried>(() => ({}))));
  return store;
}

/**
 * The plugin's settings, and whether they are loading, known or could not be
 * read. Until they are known, `values` is this browser's copy if it has one.
 */
export function useSidebarSettings() {
  const { values: live, isLoading } = useSettings();
  const connected = useRealtimeConnectionState() === "connected";
  const sdk = useSdk();
  const retried = retriedFor(sdk);
  const again = useStore(retried);
  const saved = useSavedAnswer(SAVED, savedValues);
  const values = live ?? again.values;
  useEffect(() => {
    if (values !== undefined) saveAnswer(SAVED, values);
  }, [values]);
  // bb reads settings again after every save; from then on its own answer counts.
  useEffect(() => {
    if (live && again.values) retried.setState({ values: undefined });
  }, [live, again, retried]);
  const read = useTimedRead({
    name: "settings",
    state:
      values !== undefined
        ? "ready"
        : isLoading || !connected || again.attempt
          ? "loading"
          : "failed",
    saved: saved !== undefined,
    retry: () => {
      const { attempt } = retried.getState();
      if (attempt) return attempt;
      const started = untilDeadline(sdk.plugins.getSettings({ pluginId: "gtd-sidebar" })).then(
        (answer) =>
          retried.setState({ attempt: undefined, values: answer.values as SettingValues }),
        () => retried.setState({ attempt: undefined }),
      );
      retried.setState({ attempt: started });
      return started;
    },
  });
  return { values: values ?? saved, read };
}
