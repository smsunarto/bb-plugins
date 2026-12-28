import { useCallback, useEffect, useState } from "react";
import { useRealtimeConnectionState, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { z } from "zod";
import { savedAnswer, saveAnswer } from "../lib/saved-answer";
import type { ListRead } from "./use-list-gate";

type SettingValues = NonNullable<ReturnType<typeof useSettings>["values"]>;

const SAVED = "settings";

/** What Retry read. bb's settings hook has no refetch, so the list and the rail share it here. */
const retried = createStore<{ running: boolean; values?: SettingValues }>(() => ({
  running: false,
}));

/**
 * The plugin's settings, and whether they are loading, known or could not be
 * read. Until they are known, `values` is this browser's copy if it has one.
 */
export function useSidebarSettings() {
  const { values: live, isLoading } = useSettings();
  const connected = useRealtimeConnectionState() === "connected";
  const sdk = useSdk();
  const again = useStore(retried);
  const [saved] = useState(() => savedAnswer(SAVED, z.record(z.string(), z.any())));
  const values = live ?? again.values;
  useEffect(() => {
    if (values !== undefined) saveAnswer(SAVED, values);
  }, [values]);
  const state: ListRead["state"] =
    values !== undefined
      ? "ready"
      : isLoading || !connected || again.running
        ? "loading"
        : "failed";
  const retry = useCallback(async () => {
    retried.setState({ running: true });
    const answer = await sdk.plugins
      .getSettings({ pluginId: "gtd-sidebar" })
      .catch(() => undefined);
    retried.setState({ running: false, values: answer?.values as SettingValues | undefined });
  }, [sdk]);
  return { values: values ?? saved, state, saved: saved !== undefined, retry };
}
