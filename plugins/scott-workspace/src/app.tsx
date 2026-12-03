// The Workspace page: yoji's task list, board and task page as one bb nav panel. The page owns what yoji's App shell
// did for the tasks view: it connects the store to this plugin's RPC, refetches on the server's change signal and
// after a reconnect, installs the keyboard map while mounted, and keeps the route in bb's URL (`task/<id>`).
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { connect, refresh, useConn, type Client } from "./renderer/src/data";
import { setRenameHooks, startSaver } from "./renderer/src/saver";
import { renameHooks } from "./renderer/src/actions";
import { Detail } from "./renderer/src/Detail";
import { installInputMode } from "./renderer/src/inputMode";
import { installKeyboard } from "./renderer/src/keyboard";
import { Layers } from "./renderer/src/layers/Layers";
import { Peek } from "./renderer/src/Peek";
import { subscribeUI, useUI } from "./renderer/src/store";
import { bindNavigation, showUrl, syncRoute } from "./renderer/src/Tabs";
import { TasksView } from "./renderer/src/TasksView";
import { Toasts } from "./renderer/src/Toasts";
import type { WorkspaceRpcContract } from "./server/contract";
import { plain } from "./shared/plain";
import { CHANGED_CHANNEL } from "./shared/realtime";
import "./renderer/src/styles.css";

const PATH = "workspace";

/**
 * The store's client, made once per mount: each call goes through the latest RPC client the hook returned, so a new
 * hook result never reconnects the store or drops a read in flight.
 */
function useClient(): Client {
  const rpc = useRpc<WorkspaceRpcContract>();
  const latest = useRef(rpc);
  useEffect(() => {
    latest.current = rpc;
  }, [rpc]);
  const [client] = useState<Client>(() => ({
    snapshot: () => latest.current.call("snapshot", null),
    changes: (since) => latest.current.call("changes", { since }),
    run: (op, wid) => latest.current.call("run", plain({ op, wid })),
    batch: (ops, wid) => latest.current.call("batch", plain({ ops, wid })),
    restore: (entries, wid) => latest.current.call("restore", plain({ entries, wid })),
    redo: (of, wid) => latest.current.call("redo", plain({ of, wid })),
    untrash: (items, wid) => latest.current.call("untrash", plain({ items, wid })),
    trash: (input) => latest.current.call("trash", plain(input)),
    project: (call) => latest.current.call("project", plain({ call })),
    tag: (call) => latest.current.call("tag", plain({ call })),
  }));
  return client;
}

/** Refetches on the server's change signal, and once the realtime connection comes back after a drop. */
function useLiveSnapshot(): void {
  useRealtime(CHANGED_CHANNEL, () => void refresh());
  const state = useRealtimeConnectionState();
  const dropped = useRef(false);
  useEffect(() => {
    if (state === "reconnecting") dropped.current = true;
    else if (state === "connected" && dropped.current) {
      dropped.current = false;
      void refresh();
    }
  }, [state]);
}

/**
 * Keeps the UI and bb's URL on one route. A new sub-path (a link, bb's Back) puts the UI on its route; an action that
 * moves the UI on its own (opening a project, deleting the open task) brings the URL along on the next store change.
 */
function useRouteSync(subPath: string): void {
  useEffect(() => showUrl(subPath), [subPath]);
  useEffect(() => subscribeUI(syncRoute), []);
}

function WorkspacePage({ subPath }: PluginNavPanelProps): ReactElement {
  const client = useClient();
  const nav = useBbNavigate();
  const ui = useUI();
  const conn = useConn();

  useEffect(() => connect(client), [client]);
  useEffect(() => {
    setRenameHooks(renameHooks);
    startSaver();
  }, []);
  useLiveSnapshot();
  useEffect(() => installKeyboard(), []);
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => installInputMode(page.current!), []);
  useEffect(
    () =>
      bindNavigation(
        (to, replace) => nav.toPluginPanel(PATH, { subPath: to, replace }),
        () => history.back(),
      ),
    [nav],
  );
  useRouteSync(subPath);

  return (
    <div ref={page} data-bb-plugin="scott-workspace" data-density={ui.density} className="ws-page">
      <div className="views">
        {ui.page === "task" ? (
          <Detail loading={!conn.ready} />
        ) : (
          <TasksView loading={!conn.ready} />
        )}
      </div>
      <Layers />
      <Toasts />
      <Peek />
      <div className="ws-portals" />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "workspace",
    title: "Workspace",
    icon: "scott-workspace/plugin",
    path: PATH,
    component: WorkspacePage,
  });
});
