// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/Connection.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// What a surface shows before its data arrives: a skeleton while the snapshot is on its way, and an offline card once
// the first read failed. In yoji this followed Convex's socket; here it follows the plugin's RPC store (data.ts).
import { useState, type ReactElement } from "react";
import { loadState, offlineKey, type LoadState } from "../../shared/loadState";
import { I } from "./icons";
import { refresh, useConn } from "./data";
import { useT } from "../../shared/i18n/react";

/** How long Try again reads "Trying…" after a click. */
const TRYING_MS = 1500;

/** Whether the snapshot couldn't be read: the server is unreachable or refused. */
export function useOffline(): boolean {
  const conn = useConn();
  return !conn.ready && !!conn.error;
}

/** What a surface shows for data that is `ready` or not: itself, a skeleton, or Offline. */
export const useLoadState = (ready: boolean): LoadState => loadState(ready, useOffline());

export function TryAgain({ className = "btn" }: { className?: string }): ReactElement {
  const t = useT();
  const [trying, setTrying] = useState(false);
  return (
    <button
      type="button"
      className={className}
      disabled={trying}
      onClick={() => {
        setTrying(true);
        void refresh();
        setTimeout(() => setTrying(false), TRYING_MS);
      }}
    >
      {trying ? t("shell.conn.trying") : t("shell.conn.tryAgain")}
    </button>
  );
}

/** The one offline state every surface shows in place of what it couldn't load; `what` is what comes back, like "tasks". */
export function Offline({ what }: { what: string }): ReactElement {
  const t = useT();
  return (
    <output className="empty-state">
      <span className="es-ic off" aria-hidden="true">
        {I.cloudOff}
      </span>
      <b>{t("shell.conn.unreachable")}</b>
      <span>{t(offlineKey(what))}</span>
      <TryAgain />
    </output>
  );
}
