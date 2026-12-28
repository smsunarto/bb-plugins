import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useSdk, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useBoatMachineIds } from "../../lib/machine-colors";
import { z } from "zod";
import { readUntilAnswered } from "../../lib/read-until-answered";
import { savedAnswer, saveAnswer } from "../../lib/saved-answer";
import type { SidebarMachine } from "../../lib/machines";

const PRIMARY = "primary-host";
/** The machine whose threads go unmarked; null until settings and bb's primary host are known. */
const LocalMachineContext = createContext<string | null>("");
const BoatMachineContext = createContext<ReadonlySet<string> | undefined>(undefined);

export function MachineAppearanceProvider({
  localMachineId,
  settingsKnown,
  knownMachines,
  children,
}: {
  localMachineId: unknown;
  settingsKnown: boolean;
  /**
   * bb's machine list triggers provider metadata refreshes when hosts join or leave.
   */
  knownMachines: readonly SidebarMachine[] | undefined;
  children: ReactNode;
}) {
  const setting = typeof localMachineId === "string" ? localMachineId.trim() : "";
  const sdk = useSdk();
  const [primaryHostId, setPrimaryHostId] = useState<string | null>(
    () => savedAnswer(PRIMARY, z.string()) ?? null,
  );
  // An empty setting means bb's primary host, so a single-machine user sees
  // no globe at all, not even for the frame before the read lands. The SDK
  // client is stable, so this reads once, and again only when the setting is
  // cleared. A failed read marks no machine and tries again.
  // Until settings load, a saved choice may still name another machine, so
  // no machine is marked yet.
  useEffect(() => {
    if (setting !== "") return;
    return readUntilAnswered(
      (signal) => sdk.system.config({ signal }),
      (config) => {
        const id = config.primaryHostId ?? "";
        saveAnswer(PRIMARY, id);
        setPrimaryHostId(id);
      },
    );
  }, [sdk, setting]);
  const boatIds = useBoatMachineIds(knownMachines);
  return (
    <LocalMachineContext.Provider value={settingsKnown ? setting || primaryHostId : null}>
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
