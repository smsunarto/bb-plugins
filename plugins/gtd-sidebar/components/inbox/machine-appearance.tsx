import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useSdk, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { readState, type ListRead } from "../../hooks/use-list-gate";
import { useBoatMachineIds } from "../../lib/machine-colors";
import { z } from "zod";
import { readUntilAnswered } from "../../lib/read-until-answered";
import { saveAnswer, useSavedAnswer } from "../../lib/saved-answer";
import type { SidebarMachine } from "../../lib/machines";

const PRIMARY = "primary-host";
/** The machine whose threads go unmarked; null until settings and bb's primary host are known. */
const LocalMachineContext = createContext<string | null>("");
const BoatMachineContext = createContext<ReadonlySet<string> | undefined>(undefined);

/**
 * The machine whose threads go unmarked: the setting, or bb's primary host when
 * it is empty. `id` is null until that is known.
 */
export function useLocalMachine(
  localMachineId: unknown,
  settingsKnown: boolean,
): { id: string | null; read: ListRead } {
  const setting = typeof localMachineId === "string" ? localMachineId.trim() : "";
  const sdk = useSdk();
  const saved = useSavedAnswer(PRIMARY, z.string());
  const [answer, setAnswer] = useState<string>();
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const id = (await sdk.system.config({ signal })).primaryHostId ?? "";
      saveAnswer(PRIMARY, id);
      setAnswer(id);
    },
    [sdk],
  );
  // Reads once, and again only when the setting is cleared.
  useEffect(
    () => (setting === "" ? readUntilAnswered(load, undefined, () => setFailed(true)) : undefined),
    [load, setting],
  );
  const state = readState(setting || answer, failed);
  return {
    // Until settings load, a saved choice may still name another machine.
    id: settingsKnown ? setting || (answer ?? saved ?? null) : null,
    read: {
      name: "the main machine",
      state,
      // It sets a row's columns and never its place, so it only holds the first draw.
      decorates: state !== "loading" || saved !== undefined,
      retry: load,
    },
  };
}

export function MachineAppearanceProvider({
  localMachineId,
  knownMachines,
  children,
}: {
  localMachineId: string | null;
  /**
   * bb's machine list triggers provider metadata refreshes when hosts join or leave.
   */
  knownMachines: readonly SidebarMachine[] | undefined;
  children: ReactNode;
}) {
  const boatIds = useBoatMachineIds(knownMachines);
  return (
    <LocalMachineContext.Provider value={localMachineId}>
      <BoatMachineContext.Provider value={boatIds}>{children}</BoatMachineContext.Provider>
    </LocalMachineContext.Provider>
  );
}

/** Whether a thread runs on another machine; undefined until the local one is known. */
export function useRemoteMachine(host: PluginSidebarThread["host"]): boolean | undefined {
  const localMachineId = useContext(LocalMachineContext);
  if (host === null) return false;
  return localMachineId === null ? undefined : host.id !== localMachineId;
}

/** Undefined until bb has said which machines are sandboxes. */
export function useIsBoatMachine(hostId: string | undefined): boolean | undefined {
  return useContext(BoatMachineContext)?.has(hostId ?? "");
}
