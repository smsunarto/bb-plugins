# Ported from yoji

Every file below comes from [yoji](https://github.com/firecrawl/yoji) at `62f6881` (Apache-2.0).
`scripts/port-yoji.ts` generates this table; edit the notes there.

| File                                  | yoji source                           | Kind     | Change                                                                                                |
| ------------------------------------- | ------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `src/server/validators.ts`            | `convex/validators.ts`                | adapted  | zod schemas in place of Convex validators; no session tables, and no op may name a session or a time. |
| `src/server/lib.ts`                   | `convex/lib.ts`                       | adapted  | runOps and the counter on SQLite documents (docs.ts); no calendar mirror.                             |
| `src/server/undo.ts`                  | `convex/undo.ts`                      | adapted  | restoreEntries on SQLite; no sessions.                                                                |
| `src/server/tags.ts`                  | `convex/tags.ts`                      | adapted  | On SQLite; renames reach tasks only (no sessions).                                                    |
| `src/server/projects.ts`              | `convex/projects.ts`                  | adapted  | On SQLite; no project icons.                                                                          |
| `src/server/data.ts`                  | `convex/data.ts`                      | adapted  | One snapshot read with a revision instead of paged Convex queries.                                    |
| `src/server/tasksBatch.test.ts`       | `convex/tasksBatch.test.ts`           | adapted  | Against the SQLite store; session cases rewritten for day-scheduled tasks.                            |
| `src/server/subtasks.test.ts`         | `convex/subtasks.test.ts`             | adapted  | Against the SQLite store.                                                                             |
| `src/shared/types.ts`                 | `src/shared/types.ts`                 | adapted  | Task key prefix is WS; tag colours are theme variables; Sessions stay as types only.                  |
| `src/shared/model.ts`                 | `src/shared/model.ts`                 | verbatim |                                                                                                       |
| `src/shared/ops.ts`                   | `src/shared/ops.ts`                   | verbatim |                                                                                                       |
| `src/shared/ops.test.ts`              | `src/shared/ops.test.ts`              | verbatim |                                                                                                       |
| `src/shared/tasksModel.ts`            | `src/shared/tasksModel.ts`            | verbatim |                                                                                                       |
| `src/shared/tasksModel.test.ts`       | `src/shared/tasksModel.test.ts`       | adapted  | Fixtures follow the WS prefix.                                                                        |
| `src/shared/tasksOverview.test.ts`    | `src/shared/tasksOverview.test.ts`    | verbatim |                                                                                                       |
| `src/shared/subtasks.test.ts`         | `src/shared/subtasks.test.ts`         | verbatim |                                                                                                       |
| `src/shared/parse.ts`                 | `src/shared/parse.ts`                 | adapted  | Session, length and time tokens stay; the prefix follows types.ts.                                    |
| `src/shared/parse.test.ts`            | `src/shared/parse.test.ts`            | adapted  | Fixtures follow the WS prefix.                                                                        |
| `src/shared/time.ts`                  | `src/shared/time.ts`                  | verbatim |                                                                                                       |
| `src/shared/time.test.ts`             | `src/shared/time.test.ts`             | verbatim |                                                                                                       |
| `src/shared/rowMeta.ts`               | `src/shared/rowMeta.ts`               | verbatim |                                                                                                       |
| `src/shared/rowMeta.test.ts`          | `src/shared/rowMeta.test.ts`          | verbatim |                                                                                                       |
| `src/shared/selection.ts`             | `src/shared/selection.ts`             | verbatim |                                                                                                       |
| `src/shared/selection.test.ts`        | `src/shared/selection.test.ts`        | verbatim |                                                                                                       |
| `src/shared/edits.ts`                 | `src/shared/edits.ts`                 | verbatim |                                                                                                       |
| `src/shared/quickAdd.ts`              | `src/shared/quickAdd.ts`              | verbatim |                                                                                                       |
| `src/shared/noteDrafts.ts`            | `src/shared/noteDrafts.ts`            | verbatim |                                                                                                       |
| `src/shared/noteDrafts.test.ts`       | `src/shared/noteDrafts.test.ts`       | verbatim |                                                                                                       |
| `src/shared/documentContent.ts`       | `src/shared/documentContent.ts`       | adapted  | Two https checks use startsWith (repo lint); task-key example says WS.                                |
| `src/shared/notes.test.ts`            | `src/shared/notes.test.ts`            | verbatim |                                                                                                       |
| `src/shared/fold.ts`                  | `src/shared/fold.ts`                  | verbatim |                                                                                                       |
| `src/shared/fold.test.ts`             | `src/shared/fold.test.ts`             | verbatim |                                                                                                       |
| `src/shared/motion.ts`                | `src/shared/motion.ts`                | verbatim |                                                                                                       |
| `src/shared/toasts.ts`                | `src/shared/toasts.ts`                | verbatim |                                                                                                       |
| `src/shared/toasts.test.ts`           | `src/shared/toasts.test.ts`           | verbatim |                                                                                                       |
| `src/shared/i18n/index.ts`            | `src/shared/i18n/index.ts`            | adapted  | English only; the other four catalogs stay in yoji.                                                   |
| `src/shared/i18n/react.ts`            | `src/shared/i18n/react.ts`            | verbatim |                                                                                                       |
| `src/shared/i18n/rich.ts`             | `src/shared/i18n/rich.ts`             | verbatim |                                                                                                       |
| `src/shared/i18n/nodes.ts`            | `src/shared/i18n/nodes.ts`            | verbatim |                                                                                                       |
| `src/shared/i18n/types.ts`            | `src/shared/i18n/types.ts`            | verbatim |                                                                                                       |
| `src/shared/i18n/locales/index.ts`    | `src/shared/i18n/locales/index.ts`    | adapted  | English only.                                                                                         |
| `src/shared/i18n/locales/en/index.ts` | `src/shared/i18n/locales/en/index.ts` | adapted  | Only the time, tasks and shell areas.                                                                 |
| `src/shared/i18n/locales/en/time.ts`  | `src/shared/i18n/locales/en/time.ts`  | verbatim |                                                                                                       |
| `src/shared/i18n/locales/en/tasks.ts` | `src/shared/i18n/locales/en/tasks.ts` | adapted  | yoji's product names removed from the text.                                                           |
| `src/shared/i18n/locales/en/shell.ts` | `src/shared/i18n/locales/en/shell.ts` | adapted  | yoji's product names removed from the text.                                                           |
