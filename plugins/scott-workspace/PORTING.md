# Ported from yoji

Every file below comes from [yoji](https://github.com/firecrawl/yoji) at `62f6881` (Apache-2.0).
`scripts/port-yoji.ts` generates this table; edit the notes there.

| File                                            | yoji source                                     | Kind     | Change                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/renderer/src/TasksView.tsx`                | `src/renderer/src/TasksView.tsx`                | adapted  | Project icon picker, first-run and agent pieces cut; bb page chrome.                                                                                                      |
| `src/renderer/src/Board.tsx`                    | `src/renderer/src/Board.tsx`                    | adapted  |                                                                                                                                                                           |
| `src/renderer/src/subtaskFold.test.ts`          | `src/renderer/src/subtaskFold.test.ts`          | adapted  | The data mock adds useConn; the display key is Workspace's.                                                                                                               |
| `src/renderer/src/tasksOverview.test.ts`        | `src/renderer/src/tasksOverview.test.ts`        | adapted  | The data mock adds useConn; the display key is Workspace's.                                                                                                               |
| `src/renderer/src/subtasks.test.ts`             | `src/renderer/src/subtasks.test.ts`             | adapted  | The progress ring's class is sring.                                                                                                                                       |
| `src/renderer/src/tasksWindow.test.ts`          | `src/renderer/src/tasksWindow.test.ts`          | adapted  | The data mock adds useConn.                                                                                                                                               |
| `src/renderer/src/keyboard.test.ts`             | `src/renderer/src/keyboard.test.ts`             | adapted  | Only the hover-targeting cases; the calendar, sidebar, agent, settings and In flight cases go with their features. Keys are aimed at the page root.                       |
| `src/renderer/src/textField.test.ts`            | `src/renderer/src/textField.test.ts`            | verbatim |                                                                                                                                                                           |
| `src/renderer/src/keyHints.test.ts`             | `src/renderer/src/keyHints.test.ts`             | verbatim |                                                                                                                                                                           |
| `src/renderer/src/motion.test.ts`               | `src/renderer/src/motion.test.ts`               | verbatim |                                                                                                                                                                           |
| `src/renderer/src/toasts.test.ts`               | `src/renderer/src/toasts.test.ts`               | verbatim |                                                                                                                                                                           |
| `src/renderer/src/layers/QuickAdd.test.ts`      | `src/renderer/src/layers/QuickAdd.test.ts`      | verbatim |                                                                                                                                                                           |
| `src/renderer/src/layers/submenuIntent.test.ts` | `src/renderer/src/layers/submenuIntent.test.ts` | verbatim |                                                                                                                                                                           |
| `src/renderer/src/layers/Submenu.test.ts`       | `src/renderer/src/layers/Submenu.test.ts`       | adapted  | Without the Inbox context-menu cases.                                                                                                                                     |
| `src/renderer/src/Detail.tsx`                   | `src/renderer/src/Detail.tsx`                   | adapted  | Task page without the session, owner and chat strip pieces.                                                                                                               |
| `src/renderer/src/Peek.tsx`                     | `src/renderer/src/Peek.tsx`                     | adapted  |                                                                                                                                                                           |
| `src/renderer/src/TitleText.tsx`                | `src/renderer/src/TitleText.tsx`                | adapted  | Plain links; yoji's integrations link handling cut.                                                                                                                       |
| `src/renderer/src/icons.tsx`                    | `src/renderer/src/icons.tsx`                    | adapted  | yoji's logo, brand marks and project glyph set removed.                                                                                                                   |
| `src/renderer/src/DatePicker.tsx`               | `src/renderer/src/DatePicker.tsx`               | adapted  |                                                                                                                                                                           |
| `src/renderer/src/motion.ts`                    | `src/renderer/src/motion.ts`                    | adapted  |                                                                                                                                                                           |
| `src/renderer/src/windowRuns.ts`                | `src/renderer/src/windowRuns.ts`                | verbatim |                                                                                                                                                                           |
| `src/renderer/src/keyHints.ts`                  | `src/renderer/src/keyHints.ts`                  | verbatim |                                                                                                                                                                           |
| `src/renderer/src/splitBridge.ts`               | `src/renderer/src/splitBridge.ts`               | shim     | liveQuery scoped to the Workspace page; no split view.                                                                                                                    |
| `src/renderer/src/integrationsData.ts`          | `src/renderer/src/integrationsData.ts`          | shim     | No Slack, Asana or Google: owner pickers explain, links open in the browser.                                                                                              |
| `src/renderer/src/Tabs.tsx`                     | `src/renderer/src/Tabs.tsx`                     | shim     | Routes are the bb page's sub-path instead of yoji's tab row.                                                                                                              |
| `src/renderer/src/layers/SettingsLanguage.tsx`  | `src/renderer/src/layers/SettingsLanguage.tsx`  | shim     | Only Rich.                                                                                                                                                                |
| `src/renderer/src/Connection.tsx`               | `src/renderer/src/Connection.tsx`               | adapted  | Offline is the RPC store's failed first load; Try again refetches.                                                                                                        |
| `src/renderer/src/platform.ts`                  | `src/renderer/src/platform.ts`                  | shim     | No Electron bridge; the OS comes from the browser, for key caps.                                                                                                          |
| `src/renderer/src/data.ts`                      | `src/renderer/src/data.ts`                      | shim     | RPC to the plugin server in place of Convex; pending writes replayed until the server's revision catches up.                                                              |
| `src/renderer/src/textField.ts`                 | `src/renderer/src/textField.ts`                 | verbatim |                                                                                                                                                                           |
| `src/renderer/src/Toasts.tsx`                   | `src/renderer/src/Toasts.tsx`                   | adapted  |                                                                                                                                                                           |
| `src/renderer/src/store.ts`                     | `src/renderer/src/store.ts`                     | adapted  | Only the Tasks state; preferences keyed by plugin id.                                                                                                                     |
| `src/renderer/src/actions.tsx`                  | `src/renderer/src/actions.tsx`                  | adapted  | Calendar, agents, inbox, tabs and settings actions cut.                                                                                                                   |
| `src/renderer/src/keyboard.ts`                  | `src/renderer/src/keyboard.ts`                  | adapted  | Task keys only, scoped to the Workspace page.                                                                                                                             |
| `src/renderer/src/editorModules.ts`             | `src/renderer/src/editorModules.ts`             | shim     | No lazy chunk: bb builds one app file.                                                                                                                                    |
| `src/renderer/src/TaskNotes.tsx`                | `src/renderer/src/TaskNotes.tsx`                | adapted  | Tiptap 3 editor without yoji's slash menu, uploads and task mentions (Docs phase).                                                                                        |
| `src/renderer/src/subtasks.css`                 | `src/renderer/src/subtasks.css`                 | adapted  | Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.                                                                                      |
| `src/renderer/src/TaskPage.css`                 | `src/renderer/src/TaskPage.css`                 | adapted  | Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.                                                                                      |
| `src/renderer/src/styles.css`                   | `src/renderer/src/styles.css`                   | adapted  | Generated by scripts/port-css.ts: only the task rules, scoped to the plugin root; colours, fonts and radii from bb tokens.                                                |
| `src/renderer/src/layers/Layers.tsx`            | `src/renderer/src/layers/Layers.tsx`            | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/Menu.tsx`              | `src/renderer/src/layers/Menu.tsx`              | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/Submenu.tsx`           | `src/renderer/src/layers/Submenu.tsx`           | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/submenuIntent.ts`      | `src/renderer/src/layers/submenuIntent.ts`      | verbatim |                                                                                                                                                                           |
| `src/renderer/src/layers/ContextMenu.tsx`       | `src/renderer/src/layers/ContextMenu.tsx`       | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/Display.tsx`           | `src/renderer/src/layers/Display.tsx`           | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/QuickAdd.tsx`          | `src/renderer/src/layers/QuickAdd.tsx`          | adapted  | No AI drafts, owners or calendar time; bb portal scope.                                                                                                                   |
| `src/renderer/src/Prose.css`                    | `src/renderer/src/Documents.css`                | adapted  | Generated by scripts/port-css.ts: only the prose rules task notes use; list markers restored over bb's preflight, a native checklist box in bb's accent, selectable text. |
| `src/renderer/src/layers/QuickAdd.css`          | `src/renderer/src/layers/QuickAdd.css`          | adapted  | Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.                                                                                      |
| `src/renderer/src/layers/Keys.tsx`              | `src/renderer/src/layers/Keys.tsx`              | adapted  |                                                                                                                                                                           |
| `src/renderer/src/layers/TaskPanel.tsx`         | `src/renderer/src/layers/TaskPanel.tsx`         | adapted  |                                                                                                                                                                           |
| `src/server/validators.ts`                      | `convex/validators.ts`                          | adapted  | zod schemas in place of Convex validators; no session tables, and no op may name a session or a time.                                                                     |
| `src/server/lib.ts`                             | `convex/lib.ts`                                 | adapted  | runOps and the counter on SQLite documents (docs.ts); no calendar mirror.                                                                                                 |
| `src/server/undo.ts`                            | `convex/undo.ts`                                | adapted  | restoreEntries on SQLite; no sessions.                                                                                                                                    |
| `src/server/tags.ts`                            | `convex/tags.ts`                                | adapted  | On SQLite; renames reach tasks only (no sessions).                                                                                                                        |
| `src/server/projects.ts`                        | `convex/projects.ts`                            | adapted  | On SQLite; no project icons.                                                                                                                                              |
| `src/server/data.ts`                            | `convex/data.ts`                                | adapted  | One snapshot read with a revision instead of paged Convex queries.                                                                                                        |
| `src/server/tasksBatch.test.ts`                 | `convex/tasksBatch.test.ts`                     | adapted  | Against the SQLite store; session cases rewritten for day-scheduled tasks.                                                                                                |
| `src/server/subtasks.test.ts`                   | `convex/subtasks.test.ts`                       | adapted  | Against the SQLite store.                                                                                                                                                 |
| `src/shared/types.ts`                           | `src/shared/types.ts`                           | adapted  | Task key prefix is WS; tag colours are theme variables; Sessions stay as types only.                                                                                      |
| `src/shared/model.ts`                           | `src/shared/model.ts`                           | verbatim |                                                                                                                                                                           |
| `src/shared/ops.ts`                             | `src/shared/ops.ts`                             | adapted  | createTask may name the new task's id, so the page and server agree on it (no temporary ids).                                                                             |
| `src/shared/ops.test.ts`                        | `src/shared/ops.test.ts`                        | verbatim |                                                                                                                                                                           |
| `src/shared/tasksModel.ts`                      | `src/shared/tasksModel.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/tasksModel.test.ts`                 | `src/shared/tasksModel.test.ts`                 | adapted  | Fixtures follow the WS prefix.                                                                                                                                            |
| `src/shared/tasksOverview.test.ts`              | `src/shared/tasksOverview.test.ts`              | verbatim |                                                                                                                                                                           |
| `src/shared/subtasks.test.ts`                   | `src/shared/subtasks.test.ts`                   | verbatim |                                                                                                                                                                           |
| `src/shared/parse.ts`                           | `src/shared/parse.ts`                           | adapted  | Session, length and time tokens stay; the prefix follows types.ts.                                                                                                        |
| `src/shared/parse.test.ts`                      | `src/shared/parse.test.ts`                      | adapted  | Fixtures follow the WS prefix.                                                                                                                                            |
| `src/shared/time.ts`                            | `src/shared/time.ts`                            | verbatim |                                                                                                                                                                           |
| `src/shared/loadState.ts`                       | `src/shared/loadState.ts`                       | adapted  | Offline wording names Workspace's server.                                                                                                                                 |
| `src/shared/loadState.test.ts`                  | `src/shared/loadState.test.ts`                  | verbatim |                                                                                                                                                                           |
| `src/shared/titleLinks.ts`                      | `src/shared/titleLinks.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/titleLinks.test.ts`                 | `src/shared/titleLinks.test.ts`                 | verbatim |                                                                                                                                                                           |
| `src/shared/avatarSize.ts`                      | `src/shared/avatarSize.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/avatarSize.test.ts`                 | `src/shared/avatarSize.test.ts`                 | verbatim |                                                                                                                                                                           |
| `src/shared/time.test.ts`                       | `src/shared/time.test.ts`                       | verbatim |                                                                                                                                                                           |
| `src/shared/rowMeta.ts`                         | `src/shared/rowMeta.ts`                         | verbatim |                                                                                                                                                                           |
| `src/shared/rowMeta.test.ts`                    | `src/shared/rowMeta.test.ts`                    | verbatim |                                                                                                                                                                           |
| `src/shared/selection.ts`                       | `src/shared/selection.ts`                       | verbatim |                                                                                                                                                                           |
| `src/shared/selection.test.ts`                  | `src/shared/selection.test.ts`                  | verbatim |                                                                                                                                                                           |
| `src/shared/edits.ts`                           | `src/shared/edits.ts`                           | adapted  | TAG_COLORS are the theme's terminal hues (bb tokens) instead of fixed OKLCH values.                                                                                       |
| `src/shared/quickAdd.ts`                        | `src/shared/quickAdd.ts`                        | verbatim |                                                                                                                                                                           |
| `src/shared/noteDrafts.ts`                      | `src/shared/noteDrafts.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/sync.ts`                            | `src/shared/sync.ts`                            | adapted  | Optimistic updates as snapshot-to-snapshot functions instead of Convex's local store.                                                                                     |
| `src/shared/noteDrafts.test.ts`                 | `src/shared/noteDrafts.test.ts`                 | verbatim |                                                                                                                                                                           |
| `src/shared/documentContent.ts`                 | `src/shared/documentContent.ts`                 | adapted  | Two https checks use startsWith (repo lint); task-key example says WS.                                                                                                    |
| `src/shared/notes.test.ts`                      | `src/shared/notes.test.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/fold.ts`                            | `src/shared/fold.ts`                            | verbatim |                                                                                                                                                                           |
| `src/shared/fold.test.ts`                       | `src/shared/fold.test.ts`                       | verbatim |                                                                                                                                                                           |
| `src/shared/motion.ts`                          | `src/shared/motion.ts`                          | verbatim |                                                                                                                                                                           |
| `src/shared/toasts.ts`                          | `src/shared/toasts.ts`                          | verbatim |                                                                                                                                                                           |
| `src/shared/toasts.test.ts`                     | `src/shared/toasts.test.ts`                     | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/index.ts`                      | `src/shared/i18n/index.ts`                      | adapted  | English only; the other four catalogs stay in yoji.                                                                                                                       |
| `src/shared/i18n/react.ts`                      | `src/shared/i18n/react.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/rich.ts`                       | `src/shared/i18n/rich.ts`                       | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/nodes.ts`                      | `src/shared/i18n/nodes.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/types.ts`                      | `src/shared/i18n/types.ts`                      | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/locales/index.ts`              | `src/shared/i18n/locales/index.ts`              | adapted  | English only.                                                                                                                                                             |
| `src/shared/i18n/locales/en/index.ts`           | `src/shared/i18n/locales/en/index.ts`           | adapted  | Only the time, tasks and shell areas.                                                                                                                                     |
| `src/shared/i18n/locales/en/time.ts`            | `src/shared/i18n/locales/en/time.ts`            | verbatim |                                                                                                                                                                           |
| `src/shared/i18n/locales/en/tasks.ts`           | `src/shared/i18n/locales/en/tasks.ts`           | adapted  | yoji's product names removed from the text.                                                                                                                               |
| `src/shared/i18n/locales/en/settings.ts`        | `src/shared/i18n/locales/en/settings.ts`        | adapted  | Only the keys the task views use.                                                                                                                                         |
| `src/shared/i18n/locales/en/shell.ts`           | `src/shared/i18n/locales/en/shell.ts`           | adapted  | yoji's product names removed from the text.                                                                                                                               |
| `scripts/seed.ts`                               | `convex/seed.ts`                                | adapted  | The sample week, loaded through the plugin's RPC; sessions become days. Test instances only.                                                                              |

## Kinds

- **verbatim:** yoji's file with the licence header added and the repo's formatting applied.
- **adapted:** yoji's file edited in place for bb; the Change column says how.
- **shim:** a small stand-in for a yoji module whose job bb does (Convex, Electron, the tab bar, settings).

## Backend

yoji kept its documents in Convex. Workspace keeps the same documents in the plugin's own SQLite through
`bb.storage.database()`: one `documents` table holding each task, project and tag as JSON under its
table-prefixed id, a `counters` table (the task number counter and a revision), and one RPC per write
(`run`, `batch`, `restore`, `project`, `tag`) plus `snapshot` and `changes`. Each write runs yoji's shared `applyOp` rules in one
transaction, bumps the revision and signals `changed` over bb realtime. The page applies the same rules
optimistically and keeps each write pending until a snapshot at or past its revision arrives.

bb's RPC refuses any input or result holding `undefined`, where Convex dropped such fields, so both sides send
values through a JSON round trip (`src/shared/plain.ts`).

Undo differs from yoji's on purpose. Each undo entry holds a document as the action found it and as it left it, and
undo reverses only the fields that action changed, keeping any field edited since (yoji put whole documents back,
erasing later edits). A deleted task comes back under its own id. The page picks a new task's id, so a task keeps
one id from the moment it's made, and a write naming a task still being created waits for that create. A bulk step
goes out as one batch, and every write is held to the same limit: at most 400 tasks and 400 ops (src/shared/limits.ts).

## View changes

- The page sits in bb's plugin panel and routes `task/<id>` through bb's navigation; Escape and Back return to the
  list. A cold deep link shows a task-page skeleton, then the page, or the Offline card when the server is
  unreachable (yoji's list did the same; its task page drew nothing).
- The keys sheet has two columns: the calendar and agent columns are cut.
- Task notes use yoji's prose rules with list markers restored over bb's Tailwind preflight, a native checklist
  box in bb's accent, and selectable text.
- Below 600px of panel width rows drop their middle columns; below 640px of viewport, modals fit the screen; on
  touch, rows and controls get 44px targets and the context menu keeps clear of the safe areas. yoji never ran
  narrow or on touch.
- The context menu's "Remove from calendar" reads "Clear date": it clears the task's day.

## Data model changes

- Kept: statuses (including blocked), priority, checklist sub-tasks, tags, length, day, due, owner fields, notes as
  Tiptap JSON, projects, tags with colours, undo entries.
- Task ids read `WS-n` (yoji: `YJ-n`).
- Tag colours come from the theme's ANSI palette tokens instead of fixed hex values.
- One whole snapshot on first read, then only what changed since the revision held (`changes`); yoji's paged
  queries are not ported. Each document and deletion carries the revision that last wrote it.
- English only: the catalogue keeps yoji's English strings; other languages are not ported.

## Cut

- Calendar sessions and calendar times: the server refuses an op with a time, and pickers keep only the day of a
  typed time ("fri 2pm" schedules Friday).
- The Slack and Asana inbox and owners from them; the owner picker has no people source.
- The yoji Agent, AI sub-task drafts and the Claude badge, sign-in and accounts.
- Image uploads in notes, the slash menu, format bubble and task mentions (they arrive with Docs).
- Project icons, the sidebar, the tab bar, split view, ⌘K, ⌘J, ⌘\\ and the account and settings keys: bb owns them.

## Checks

- yoji's tests for the model, quick add, sub-tasks, notes, selection, folding and toasts run here; the table marks
  those adapted to Workspace's names and cuts.
- `.oxlintrc.json` turns off the jsx-a11y interaction rules and the React compiler rules (`refs`, `purity`,
  `set-state-in-effect`, `exhaustive-deps`) for `src/renderer/**`: yoji's views break them by design (rows act on
  clicks and on the page-wide keyboard map), and rewriting them would change the ported behaviour. It also quiets
  the complexity, effect-dependency, index-key and promise warnings in the ported `src/shared/**`, `src/renderer/**`
  and `src/server/undo.ts`, which keep yoji's structure.
- `scripts/port-css.ts` regenerates the stylesheets and fails on a raw colour or a universal-bucket selector.
