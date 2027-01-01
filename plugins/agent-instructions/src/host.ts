import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { documentHostHandlers } from "./host/documents.ts";
import { hostContract, hostSignals } from "./contract/host.ts";
import { createSyncHostHandlers, disposeSyncHost } from "./host/mirror.ts";

export function createHostEntry(options: { devinDir?: string | null } = {}) {
  return experimental_defineHostEntry({
    contract: hostContract,
    experimental_signals: hostSignals,
    handlers: { ...documentHostHandlers, ...createSyncHostHandlers(options) },
    dispose: disposeSyncHost,
  });
}

export default createHostEntry();
