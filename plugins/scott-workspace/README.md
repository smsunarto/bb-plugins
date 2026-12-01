# Workspace

A keyboard-first task list, board and task page for bb, ported from
[yoji](https://github.com/firecrawl/yoji) (`firecrawl/yoji@62f6881`, Apache-2.0).
"Workspace" is a working name. Docs follow in a later phase.

It keeps yoji's task model (statuses including Blocked, checklist sub-tasks,
tags, projects, length, day and due dates, notes as Tiptap JSON), its grouping
and Display options, quick add, the Hidden tray, bulk edits and undo. yoji's
Convex backend is replaced by this plugin's own server and SQLite database.

It runs beside the Tasks plugin (`scott-tasks`) and shares nothing with it: its
own database, plugin id and routes.

## Layout

- `src/shared/`: yoji's task model, rules and parser, with yoji's tests.
- `src/renderer/src/`: yoji's views, ported onto bb.
- `src/server/`: the SQLite store and RPC contract that replace yoji's Convex
  functions.
- `PORTING.md`: every file ported from yoji and how it changed.
- `scripts/port-yoji.ts`: copies a yoji file in with its licence header and
  regenerates `PORTING.md`.

## Licence

Apache-2.0, as yoji. See `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`.
