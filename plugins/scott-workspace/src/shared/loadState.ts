// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/loadState.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// What a screen shows before its data arrives, the same on every surface: a skeleton while the server is on its way,
// and "Can't reach the Workspace server" once the connection has been down for longer than a blip. Data that has already
// arrived stays on screen while offline, under the sidebar's Offline line.
import type { Key } from "./i18n";

export type LoadState = "ready" | "loading" | "offline";

export const loadState = (ready: boolean, offline: boolean): LoadState =>
  ready ? "ready" : offline ? "offline" : "loading";

/** The offline card's sentence for what a surface waits for, as it names it (`what`, like "tasks"). */
export const offlineKey = (what: string): Key =>
  (
    ({
      tasks: "shell.offline.tasks",
      inbox: "shell.offline.inbox",
      chats: "shell.offline.chats",
      connections: "shell.offline.connections",
      documents: "shell.offline.documents",
      "work in flight": "shell.offline.flight",
    }) as const satisfies Record<string, Key>
  )[what] ?? "shell.offline.other";

/** The offline line's sentence above content that stays, such as the calendar's month, week or day. */
export const offlineBarKey = (what: string): Key =>
  (
    ({
      month: "shell.offlineBar.month",
      week: "shell.offlineBar.week",
      day: "shell.offlineBar.day",
    }) as const satisfies Record<string, Key>
  )[what] ?? "shell.offlineBar.other";
