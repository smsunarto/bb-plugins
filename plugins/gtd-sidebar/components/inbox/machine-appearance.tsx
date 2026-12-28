import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useSdk, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { READ_DEADLINE_MS } from "../../hooks/use-list-gate";
import { useBoatMachineIds } from "../../lib/machine-colors";
import { z } from "zod";
import { readUntilAnswered } from "../../lib/read-until-answered";
import { saveAnswer, useSavedAnswer } from "../../lib/saved-answer";
import type { SidebarMachine } from "../../lib/machines";

const PRIMARY = "primary-host";
/** A machine id, null while it is still being read, or undefined when it can't be. */
type LocalMachineId = string | null | undefined;

const LocalMachineContext = createContext<LocalMachineId>("");
const BoatMachineContext = createContext<ReadonlySet<string> | undefined>(undefined);

/**
 * The machine whose threads go unmarked: the setting, or bb's primary host when
 * it is empty. A read that fails or stays out marks no machine and goes on trying.
 */
export function useLocalMachine(localMachineId: unknown, settingsKnown: boolean): LocalMachineId {
  const setting = typeof localMachineId === "string" ? localMachineId.trim() : "";
  const sdk = useSdk();
  const saved = useSavedAnswer(PRIMARY, z.string());
  const [answer, setAnswer] = useState<LocalMachineId>(saved ?? null);
  // Reads once, and again only when the setting is cleared.
  useEffect(() => {
    if (setting !== "") return;
    const giveUp = () => setAnswer((known) => known ?? undefined);
    // It leaves an answer alone, so nothing needs to clear it.
    setTimeout(giveUp, READ_DEADLINE_MS);
    return readUntilAnswered(
      (signal) => sdk.system.config({ signal }),
      (config) => {
        const id = config.primaryHostId ?? "";
        saveAnswer(PRIMARY, id);
        setAnswer(id);
      },
      giveUp,
    );
  }, [sdk, setting]);
  // Until settings load, a saved choice may still name another machine.
  return settingsKnown ? setting || answer : undefined;
}

export function MachineAppearanceProvider({
  localMachineId,
  knownMachines,
  children,
}: {
  localMachineId: LocalMachineId;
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

/** Whether a thread runs on another machine; null and undefined as in `LocalMachineId`. */
export function useRemoteMachine(host: PluginSidebarThread["host"]): boolean | null | undefined {
  const localMachineId = useContext(LocalMachineContext);
  if (host === null) return false;
  return typeof localMachineId === "string" ? host.id !== localMachineId : localMachineId;
}

/** Undefined until bb has said which machines are sandboxes. */
export function useIsBoatMachine(hostId: string | undefined): boolean | undefined {
  return useContext(BoatMachineContext)?.has(hostId ?? "");
}
