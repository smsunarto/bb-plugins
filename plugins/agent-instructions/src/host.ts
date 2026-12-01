import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { documentHostHandlers } from "./documents/host.ts";
import { hostContract, hostSignals } from "./host-contract.ts";
import { createSyncHostHandlers, disposeSyncHost } from "./sync/host.ts";

export function createHostEntry(options: { devinDir?: string | null } = {}) {
  return experimental_defineHostEntry({
    contract: hostContract,
    experimental_signals: hostSignals,
    handlers: { ...documentHostHandlers, ...createSyncHostHandlers(options) },
    dispose: disposeSyncHost,
  });
}

export default createHostEntry();
