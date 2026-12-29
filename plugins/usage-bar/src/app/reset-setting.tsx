import { UrlLink, useRealtime } from "@get-bb/plugin-sdk/app";
import type { ResetStore } from "./reset-store.ts";

/** Names the source beside the setting, and applies a change to this window at once. */
export function createResetSetting(store: ResetStore) {
  return function ResetSetting() {
    useRealtime("codex-reset-setting", () => void store.refresh());
    return (
      <p className="text-sm text-muted-foreground">
        The countdown shows a forecast by a third party for every Codex account, not your own weekly
        limit. The bb server sends the site nothing about you, this machine or your accounts. Data:{" "}
        <UrlLink href="https://codex-reset.com/" className="underline underline-offset-2">
          codex-reset.com
        </UrlLink>
      </p>
    );
  };
}
