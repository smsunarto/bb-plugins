import "./app.css";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  definePluginApp,
  useBbNavigate,
  useComposer,
  useComposers,
  useSdk,
  useSidebarSplitLayout,
} from "@get-bb/plugin-sdk/app";
import { CheatsheetPage } from "./cheatsheet-page.tsx";
import { VIMIUM_COMMANDS } from "./direct-shortcuts.ts";
import {
  mountLinkHints,
  runVimiumCommand,
  setBbNavigation,
  vimiumCommandAvailable,
} from "./link-hints.ts";

import {
  readFavorites,
  setProviderShortcuts,
  shortcutSelection,
  targetProvider,
  type ProviderShortcut,
} from "./provider-shortcuts.ts";

const CHEATSHEET_PATH = "cheatsheet";

type ComposerSelection = NonNullable<ReturnType<typeof useComposer>["selection"]>;

/** Where a new-thread composer's model catalog lives: its reused environment, host, or project. */
function newThreadRouting(selection: ComposerSelection) {
  const environment = selection.environment;
  if (environment?.type === "reuse") return { environmentId: environment.environmentId };
  if (environment?.type === "host" && environment.hostId)
    return { hostId: environment.hostId, projectId: selection.projectId };
  if (environment?.type === "provider" && environment.machine?.type === "existing")
    return { hostId: environment.machine.hostId, projectId: selection.projectId };
  return { projectId: selection.projectId };
}

/** True once the composer's selection moved on from the snapshot a shortcut started from. */
function selectionChanged(current: ComposerSelection | null | undefined, from: ComposerSelection) {
  return (
    current?.providerId !== from.providerId ||
    current?.model !== from.model ||
    current?.reasoningLevel !== from.reasoningLevel ||
    current?.serviceTier !== from.serviceTier ||
    current?.projectId !== from.projectId ||
    JSON.stringify(current?.environment) !== JSON.stringify(from.environment)
  );
}

/** Opens destinations that have no link on screen, through bb's own navigation. */
function NavigationBridge() {
  const navigate = useBbNavigate();
  const routeComposer = useComposer();
  const composers = useComposers();
  const routeScope = routeComposer.scope;
  const split = useSidebarSplitLayout();
  const focusedThreadId = split
    ? split.panes.find((pane) => pane.isFocused)?.threadId
    : routeScope.kind === "thread"
      ? routeScope.threadId
      : null;
  // The split SDK identifies thread panes; a null threadId can also be a plugin page.
  const composer =
    split && !focusedThreadId
      ? null
      : (composers.find((candidate) =>
          focusedThreadId
            ? candidate.scope.kind === "thread" && candidate.scope.threadId === focusedThreadId
            : candidate.scope.kind === "new-thread",
        ) ?? (split ? null : routeComposer));
  const sdk = useSdk();
  const scope = composer?.scope;
  useEffect(() => {
    if (!composer || !scope) return;
    let disposed = false;
    let activeTimeout: number | undefined;
    let pending = false;
    let activeController: AbortController | null = null;
    setProviderShortcuts((action: ProviderShortcut) => {
      const selection = composer.selection;
      if (!selection?.providerId || (scope.kind !== "thread" && scope.kind !== "new-thread"))
        return false;
      if (pending) return true;
      const favorites = readFavorites(window.localStorage);
      const providerId =
        action === "provider" ? targetProvider(selection, favorites) : selection.providerId;
      if (!providerId) return false;
      pending = true;
      const controller = new AbortController();
      activeController = controller;
      let timeout: number | undefined;
      const deadline = new Promise<never>((_, reject) => {
        activeTimeout = timeout = window.setTimeout(() => {
          controller.abort();
          reject(new Error("Provider shortcut timed out. Try again."));
        }, 15_000);
      });
      const apply = async () => {
        const threadEnvironment =
          scope.kind === "thread"
            ? (await sdk.threads.get({ threadId: scope.threadId })).environmentId
            : undefined;
        const routing =
          scope.kind !== "thread"
            ? newThreadRouting(selection)
            : threadEnvironment
              ? { environmentId: threadEnvironment }
              : {};
        if (controller.signal.aborted) return;
        // A switch lands only on a provider this machine offers, as bb's own picker lists them:
        // none disabled in Settings.
        const offered =
          action === "provider"
            ? new Set(
                (await sdk.providers.list({ ...routing, signal: controller.signal })).map(
                  (provider) => provider.id,
                ),
              )
            : undefined;
        const target = offered ? targetProvider(selection, favorites, offered) : providerId;
        if (!target) throw new Error("No other enabled provider to switch to");
        if (controller.signal.aborted) return;
        const catalog = await sdk.providers.models({
          ...routing,
          providerId: target,
          signal: controller.signal,
        });
        if (catalog.modelLoadError)
          throw new Error(catalog.modelLoadError.detail ?? "Could not load provider models");
        // Selection writes belong to the original visible composer and snapshot.
        if (controller.signal.aborted || selectionChanged(composer.selection, selection)) return;
        const models =
          action === "provider"
            ? catalog.models
            : [...catalog.models, ...catalog.selectedOnlyModels];
        const next = shortcutSelection(action, selection, models, favorites, offered);
        if (next) await composer.setSelection(next);
      };
      void Promise.race([apply(), deadline])
        .catch((error: unknown) => {
          if (disposed) return;
          toast.error(
            error instanceof Error ? error.message : "Could not update provider settings",
          );
        })
        .finally(() => {
          window.clearTimeout(timeout);
          pending = false;
        });
      return true;
    });
    return () => {
      disposed = true;
      window.clearTimeout(activeTimeout);
      activeController?.abort();
      setProviderShortcuts(null);
    };
  }, [composer, sdk, scope]);
  useEffect(() => {
    setBbNavigation({
      openThread: (threadId) => navigate.toThread(threadId),
      // Pressed on the page itself, `?` must not stack a duplicate history entry.
      openCheatsheet: () =>
        navigate.toPluginPanel(CHEATSHEET_PATH, {
          replace: window.location.pathname.endsWith(`/${CHEATSHEET_PATH}`),
        }),
    });
    return () => setBbNavigation(null);
  }, [navigate]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "thread-navigation", component: NavigationBridge });
  app.slots.navPanel({
    id: "cheatsheet",
    title: "Vimium Cheatsheet",
    icon: "vimium/plugin",
    path: CHEATSHEET_PATH,
    component: CheatsheetPage,
  });
  app.contentScripts.register({
    id: "link-hints",
    mount: mountLinkHints,
  });
  for (const command of VIMIUM_COMMANDS) {
    app.commands.register({
      id: command.id,
      title: command.title,
      isAvailable: vimiumCommandAvailable,
      run: () => runVimiumCommand(command.action),
    });
  }
});
