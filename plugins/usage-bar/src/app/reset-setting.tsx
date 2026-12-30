import { useRealtime } from "@get-bb/plugin-sdk/app";
import { SourceCredit } from "./reset-link.tsx";
import type { ResetStore } from "./reset-store.ts";

/** Names the source beside the setting, and applies a change to this window at once. */
export function createResetSetting(store: ResetStore) {
  return function ResetSetting() {
    useRealtime("codex-reset-setting", () => void store.refresh());
    return (
      <p className="text-sm text-muted-foreground">
        The countdown shows only while an announced reset lies ahead. It is a forecast by a third
        party for every Codex account, not your own weekly limit. The bb server sends the site
        nothing about you, this machine or your accounts. <SourceCredit />
      </p>
    );
  };
}
