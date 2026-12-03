// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/locales/en/shell.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The app shell on the Mac and phone: the sidebar and tab bar, the tabs, the ⌘K palette and phone Search, the
// keyboard shortcuts sheet, the profile menu and accounts, first run and Setup, signing in, the connection line and
// Offline, the update and sign-in cards, toasts, voice input, the menu bar dropdown and the Electron menus, tray and
// session notifications. Keys say where a string shows; the same words on both apps share a key.
export default {
  // Workspace (bb): refusals for what yoji's calendar and file storage did, which this plugin doesn't have.
  "shell.noCalendar": "Calendar times aren’t available in Workspace yet. Give it a day instead.",
  "shell.noUploads": "Images can’t be added to descriptions in Workspace yet.",
  "shell.newTask": "New task",
  "shell.undo": "Undo",

  "shell.keys.everywhere": "Everywhere",
  "shell.keys.goTasks": "Go to tasks",
  "shell.keys.listBoard": "List or board",
  "shell.keys.filter": "Filter tasks",
  "shell.keys.close": "Close or deselect",
  "shell.keys.sheet": "This sheet",
  "shell.keys.task": "Hovered or selected task",
  "shell.keys.moveSelection": "Move selection",
  "shell.keys.status": "Status",
  "shell.keys.priority": "Priority",
  "shell.keys.tags": "Tags",
  "shell.keys.schedule": "Schedule or move",
  "shell.keys.length": "Length",
  "shell.keys.markDone": "Mark done",
  "shell.keys.open": "Open",
  "shell.keys.select": "Select or unselect",
  "shell.keys.selectMore": "Select more",
  "shell.keys.selectAll": "Select all",

  "shell.cmd.noMatches": "No matches",

  "shell.conn.unreachable": "Can’t reach the Workspace server",
  "shell.conn.trying": "Trying…",
  "shell.conn.tryAgain": "Try again",
  "shell.offline.tasks":
    "Check your connection. Workspace keeps trying and shows your tasks as soon as it’s back.",
  "shell.offline.inbox":
    "Check your connection. Workspace keeps trying and shows your inbox as soon as it’s back.",
  "shell.offline.chats":
    "Check your connection. Workspace keeps trying and shows your chats as soon as it’s back.",
  "shell.offline.connections":
    "Check your connection. Workspace keeps trying and shows your connections as soon as it’s back.",
  "shell.offline.documents":
    "Check your connection. Workspace keeps trying and shows your documents as soon as it’s back.",
  "shell.offline.flight":
    "Check your connection. Workspace keeps trying and shows your work in flight as soon as it’s back.",
  "shell.offline.other":
    "Check your connection. Workspace keeps trying and shows everything as soon as it’s back.",
  "shell.offlineBar.month":
    "Can’t reach the Workspace server. Your month shows as soon as it’s back.",
  "shell.offlineBar.week":
    "Can’t reach the Workspace server. Your week shows as soon as it’s back.",
  "shell.offlineBar.day": "Can’t reach the Workspace server. Your day shows as soon as it’s back.",
  "shell.offlineBar.other":
    "Can’t reach the Workspace server. Everything shows as soon as it’s back.",

  "shell.toast.dismiss": "Dismiss notification",
  "shell.nothingToUndo": "Nothing to undo",
  "shell.undoBusy": "Saving… press Undo again when it's done",
  "shell.notConfirmed": "Can't undo: that save wasn't confirmed",
  "shell.cantUndoChange": "That change can't be undone",
  "shell.undone": "Undone",
  "shell.redo": "Redo",
  "shell.redone": "Redone",
  "shell.nothingToRedo": "Nothing to redo",
  "shell.showRemoved": "Show",
  "shell.redoBusy": "Saving… press Redo again when it's done",
  "shell.alreadyRestored": "Already restored",
  "shell.movedToTrash": "Moved to trash",
  "shell.movedNToTrash": "Moved {n} to trash",
  "shell.restoreTrashed": "Restore",
  "shell.restoredTrashed": "Restored",
  // Workspace (bb): undo keeps fields changed after the action, and says how many tasks kept one.
  "shell.notConnected": "Not connected",
  // Workspace (bb): the cap one change has (shared/limits.ts).
  "shell.tooManyTasks":
    "One change can touch at most {count} tasks. Pick fewer, or filter the list first.",

  "shell.submenu.loadFailed": "Couldn’t load this list",
} satisfies Record<string, import("../../types").Message>;
