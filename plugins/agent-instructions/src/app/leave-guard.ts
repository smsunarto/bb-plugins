import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import {
  askToLeave,
  dirtyOpenPage,
  nothingOpen,
  setOpenPage,
  strandedPage,
  subscribe,
} from "./drafts.ts";
import { PANEL_PATH } from "./routes.ts";

const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();

/**
 * Asks before unsaved edits are left behind. This plugin's own links ask first. bb gives a plugin
 * no way to hold its navigation, so any other way out (the rail, Back, a shortcut) is undone: the
 * page comes back with the question, and Discard goes on to where the person was heading.
 */
export function useLeaveGuard(page: string): void {
  const navigate = useBbNavigate();
  const [owner] = useState(() => Symbol("page"));
  const dirty = useSyncExternalStore(subscribe, () => dirtyOpenPage() !== null);
  const reopen = useRef((_subPath: string, _replace: boolean) => {});
  useLayoutEffect(() => {
    reopen.current = (subPath, replace) => navigate.toPluginPanel(PANEL_PATH, { subPath, replace });
  }, [navigate]);
  useLayoutEffect(() => {
    setOpenPage(owner, page);
    const left = strandedPage();
    if (left !== null)
      askToLeave(
        left,
        () => {},
        () => reopen.current(left, true),
      );
  }, [owner, page]);
  useLayoutEffect(
    () => () => {
      setOpenPage(owner, null);
      const back = reopen.current;
      // The next page, or another pane with this one, has to be on screen first.
      setTimeout(() => {
        const left = strandedPage();
        if (left === null || !nothingOpen()) return;
        askToLeave(left, () => window.history.back());
        back(left, false);
      });
    },
    [owner],
  );
  useEffect(() => {
    if (!dirty) return;
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);
}
