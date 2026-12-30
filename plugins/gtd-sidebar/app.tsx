// @smsunarto/bb-plugin-gtd-sidebar — an action-oriented replacement for bb's
// sidebar thread list, and a reference for `app.slots.experimental_threadList`.
//
// Active threads are grouped by who acts next. Every section orders by when
// each thread arrived on it, most recent first.
import { definePluginApp, experimental_THREAD_INFO_ROW_GROUPS } from "@get-bb/plugin-sdk/app";
import "./app.css";
import { ThreadInbox } from "./components/inbox/thread-inbox";
import { mountNewThreadFabStyle } from "./components/inbox/new-thread-fab-style";
import { LinearRail } from "./components/nav/linear-rail";
import { RailHeader } from "./components/nav/rail-header";
import { CapyNavigation } from "./components/nav/capy-navigation";
import { BLOCKED_ICON, BlockedCardRow, BlockedInfoRow } from "./components/blocked-details";
import { ThreadHeaderTitle } from "./components/thread-header-title";
import { archiveThread, canSettleThread } from "./lib/sidebar-actions-bridge";
import { newThreadHeaderAction, settleHeaderAction } from "./lib/header-actions";
import { disposeCaptainAvailability } from "./hooks/use-captain";
import { cancelComposeKeyboardHandoff } from "./lib/compose-keyboard";
import { mountPhoneDrawer } from "./lib/phone-drawer";
import { mountPhoneDrawerStyle } from "./lib/phone-drawer-style";

export default definePluginApp((app) => {
  // Versions up to 0.4.x cached the shelves and provider marks in web storage,
  // which bb's uninstall never clears. Drop those entries on the way in.
  try {
    for (const key of ["gtd-sidebar:v1:lifecycle-rows", "gtd-sidebar:v1:providers"]) {
      localStorage.removeItem(key);
    }
  } catch {
    // No web storage here, so nothing was ever left behind.
  }

  app.slots.experimental_threadList({
    id: "inbox",
    title: "GTD Sidebar (Inbox)",
    description: "Next Action and Waiting, with the newest arrivals first.",
    component: ThreadInbox,
  });

  // Automatic chooses the first third-party provider. Keep explicit Capy picks intact.
  app.slots.experimental_sidebarNavigation({
    id: "linear-rail",
    title: "GTD Sidebar (Linear Rail)",
    placement: "rail",
    component: LinearRail,
    headerComponent: RailHeader,
  });

  app.slots.experimental_sidebarNavigation({
    id: "capy-list",
    title: "GTD Sidebar (Capy List)",
    description: "Capy-style rows above the thread list, Search included.",
    placement: "list",
    component: CapyNavigation,
  });

  // The open thread's title shows its [Scope] as the chip its row has.
  app.slots.experimental_threadHeaderTitle({
    id: "scoped-title",
    component: ThreadHeaderTitle,
  });

  // A blocked thread's reason in its details: bb's context card on a wide pane, else the Info tab.
  app.experimental_icons.register(BLOCKED_ICON);
  app.slots.experimental_threadContextCardRow({
    id: "blocked",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    component: BlockedCardRow,
  });
  app.slots.experimental_threadInfoRow({
    id: "blocked",
    group: experimental_THREAD_INFO_ROW_GROUPS.thread,
    component: BlockedInfoRow,
  });

  // On a phone, New thread and Settle are rows of the open thread's "…" menu.
  app.slots.experimental_threadAction(newThreadHeaderAction);
  app.slots.experimental_threadAction(settleHeaderAction);

  // On a phone the thread list floats a New thread pill in place of bb's
  // New thread navigation row.
  app.contentScripts.register({
    id: "new-thread-fab-style",
    mount: ({ signal }) => mountNewThreadFabStyle(document, signal),
  });

  app.commands.register({
    id: "settle-thread",
    title: "GTD Sidebar: settle thread",
    // Hidden on a thread that stays open, such as a Captain (lib/long-lived).
    isAvailable: ({ threadId }) => threadId !== null && canSettleThread(threadId),
    run: ({ threadId }) => {
      if (threadId !== null) archiveThread(threadId);
    },
  });

  // The phone drawer dismisses the keyboard as it opens and plays a light
  // haptic once fully open.
  app.contentScripts.register({
    id: "phone-drawer",
    mount: ({ signal }) => {
      const disposeEffects = mountPhoneDrawer(document, signal);
      const disposeStyle = mountPhoneDrawerStyle(document, signal);
      return () => {
        cancelComposeKeyboardHandoff(document);
        disposeEffects();
        disposeStyle();
      };
    },
  });

  // Unsubscribe Captain availability listeners when this bundle swaps or disables.
  app.contentScripts.register({
    id: "captain-availability",
    mount: () => disposeCaptainAvailability,
  });
});
