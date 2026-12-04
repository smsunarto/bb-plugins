#!/usr/bin/env bun
/**
 * Copies yoji files into this plugin, each with the Apache-2.0 header, and
 * writes PORTING.md, the list of every ported file.
 *
 *   bun scripts/port-yoji.ts <yoji checkout at 62f6881>
 *
 * A target that already exists is left alone, so rerunning only adds files
 * newly listed in FILES; the hand edits made after copying survive. To record
 * what changed in a file, edit its `note` here and rerun to refresh PORTING.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const YOJI_COMMIT = "62f6881";

/** How a ported file relates to yoji's: copied unchanged but for the header, changed for bb, or a stand-in with yoji's name and interface. */
type Kind = "verbatim" | "adapted" | "shim";
interface Ported {
  from: string;
  to: string;
  kind: Kind;
  note?: string;
}

const s = (name: string, kind: Kind = "verbatim", note?: string): Ported => ({
  from: `src/shared/${name}`,
  to: `src/shared/${name}`,
  kind,
  note,
});

const r = (name: string, kind: Kind = "adapted", note?: string): Ported => ({
  from: `src/renderer/src/${name}`,
  to: `src/renderer/src/${name}`,
  kind,
  note,
});
const c = (name: string, to: string, note: string): Ported => ({
  from: `convex/${name}`,
  to: `src/server/${to}`,
  kind: "adapted",
  note,
});

export const FILES: Ported[] = [
  r(
    "TasksView.tsx",
    "adapted",
    "Project icon picker, first-run and agent pieces cut; bb page chrome. With yoji's sidebar cut, the project tabs and crumb take its project create, rename and delete (Sidebar.tsx NameInput and ProjectNav). The inline rename saves through saver.ts against the title it opened with.",
  ),
  r("Board.tsx"),
  r(
    "subtaskFold.test.ts",
    "adapted",
    "The data mock adds useConn; the display key is Workspace's.",
  ),
  r(
    "tasksOverview.test.ts",
    "adapted",
    "The data mock adds useConn; the display key is Workspace's.",
  ),
  r("subtasks.test.ts", "adapted", "The progress ring's class is sring."),
  r("tasksWindow.test.ts", "adapted", "The data mock adds useConn."),
  r(
    "keyboard.test.ts",
    "adapted",
    "Only the hover-targeting cases; the calendar, sidebar, agent, settings and In flight cases go with their features. Keys are aimed at the page root. Adds the activation-key cases.",
  ),
  r("textField.test.ts", "verbatim"),
  r("keyHints.test.ts", "verbatim"),
  r("motion.test.ts", "verbatim"),
  r("toasts.test.ts", "adapted", "An undoable toast passes its undo action instead of true."),
  r("layers/QuickAdd.test.ts", "verbatim"),
  r("layers/submenuIntent.test.ts", "verbatim"),
  r("layers/Submenu.test.ts", "adapted", "Without the Inbox context-menu cases."),
  r(
    "Detail.tsx",
    "adapted",
    "Task page without the session, owner and chat strip pieces; the title saves through saver.ts with the text it showed and sits on one line until focused.",
  ),
  r("Peek.tsx"),
  r("TitleText.tsx", "adapted", "Plain links; yoji's integrations link handling cut."),
  r("icons.tsx", "adapted", "yoji's logo, brand marks and project glyph set removed."),
  r("DatePicker.tsx"),
  r(
    "motion.ts",
    "adapted",
    "useFlip takes an arrangement signature and reads positions only when it changes; yoji read every row on every render.",
  ),
  r("windowRuns.ts", "verbatim"),
  r("keyHints.ts", "verbatim"),
  r("splitBridge.ts", "shim", "liveQuery scoped to the Workspace page; no split view."),
  r(
    "integrationsData.ts",
    "shim",
    "No Slack, Asana or Google: owner pickers explain, links open in the browser.",
  ),
  r("Tabs.tsx", "shim", "Routes are the bb page's sub-path instead of yoji's tab row."),
  r("layers/SettingsLanguage.tsx", "shim", "Only Rich."),
  r(
    "Connection.tsx",
    "adapted",
    "Offline is the RPC store's failed first load; Try again refetches.",
  ),
  r("platform.ts", "shim", "No Electron bridge; the OS comes from the browser, for key caps."),
  r(
    "data.ts",
    "shim",
    "RPC to the plugin server in place of Convex; pending writes replayed until the server's revision catches up. Undo asks saver.ts first, so it never removes a task with unsaved text.",
  ),
  r("textField.ts", "verbatim"),
  r("Toasts.tsx"),
  r("store.ts", "adapted", "Only the Tasks state; preferences keyed by plugin id."),
  r(
    "actions.tsx",
    "adapted",
    "Calendar, agents, inbox, tabs and settings actions cut. Rename saves through saver.ts against the title it opened with, and opens the task when another window saved first.",
  ),
  r(
    "keyboard.ts",
    "adapted",
    "Task keys only, scoped to the Workspace page; ⇧↵ opens the selected task in the side panel, which yoji opened only from Agents and Inbox. ⌘Z also works over the Tags sheet. A control the keyboard focused keeps Enter and Space for itself, and moving the selection takes focus off it.",
  ),
  {
    from: "src/renderer/src/keyboard.ts",
    to: "src/renderer/src/inputMode.ts",
    kind: "adapted",
    note: "yoji's input mode from keyboard.ts, marked on the page root. A click mark holds until the browser shows focus (:focus-visible on a focus change) instead of yoji's key timer, and a popover keeps the motion of the input that opened it.",
  },
  r("editorModules.ts", "shim", "No lazy chunk: bb builds one app file."),
  r(
    "TaskNotes.tsx",
    "adapted",
    "Tiptap 3 editor without yoji's slash menu, uploads and task mentions (Docs phase). Saves through saver.ts, which keeps the draft until the server confirms it and refuses to save over text the editor didn't show.",
  ),
  r(
    "subtasks.css",
    "adapted",
    "Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.",
  ),
  r(
    "TaskPage.css",
    "adapted",
    "Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.",
  ),
  r(
    "styles.css",
    "adapted",
    "Generated by scripts/port-css.ts: only the task rules, scoped to the plugin root; colours, fonts and radii from bb tokens.",
  ),
  r("layers/Layers.tsx"),
  r("layers/Menu.tsx"),
  r("layers/Submenu.tsx"),
  r("layers/submenuIntent.ts", "verbatim"),
  r("layers/ContextMenu.tsx"),
  r("layers/Display.tsx"),
  r("layers/QuickAdd.tsx", "adapted", "No AI drafts, owners or calendar time; bb portal scope."),
  {
    from: "src/renderer/src/Documents.css",
    to: "src/renderer/src/Prose.css",
    kind: "adapted",
    note: "Generated by scripts/port-css.ts: only the prose rules task notes use; list markers restored over bb's preflight, a native checklist box in bb's accent, selectable text.",
  },
  r(
    "layers/QuickAdd.css",
    "adapted",
    "Generated by scripts/port-css.ts: scoped to the plugin root, colours from bb tokens.",
  ),
  {
    from: "src/renderer/src/layers/Settings.tsx",
    to: "src/renderer/src/layers/Tags.tsx",
    kind: "adapted",
    note: "Only the Tags section, as a sheet over the Tasks view; delete counts tasks only (no sessions); the colour picker draws beside the sheet; a tag dropped on itself stays.",
  },
  {
    from: "src/renderer/src/layers/Settings.css",
    to: "src/renderer/src/layers/Tags.css",
    kind: "adapted",
    note: "Generated by scripts/port-css.ts: the Tags section's rules; colours paint as background-color; bb's destructive colours; 44px targets on touch.",
  },
  r("layers/Keys.tsx"),
  r("layers/TaskPanel.tsx"),
  c(
    "validators.ts",
    "validators.ts",
    "zod schemas in place of Convex validators; no session tables, and no op may name a session or a time. Ids are checked per table, and tag and project names as tags.ts and projects.ts store them; undo entries carry the document as the action left it.",
  ),
  c(
    "lib.ts",
    "lib.ts",
    "runOps and the counter on SQLite documents (docs.ts); no calendar mirror. Task numbers never go back, repeated ids run once, and a typed save refuses unless each field is still at a version it names (docs.ts field versions), and refuses one to a deleted task.",
  ),
  c(
    "undo.ts",
    "undo.ts",
    "On SQLite; no sessions. All or nothing: refuses unless every document is still at the row version the action left it at, and checks the result as a normal write would.",
  ),
  c("tags.ts", "tags.ts", "On SQLite; renames reach tasks only (no sessions)."),
  c("projects.ts", "projects.ts", "On SQLite; no project icons."),
  c(
    "data.ts",
    "data.ts",
    "One snapshot read with a revision instead of paged Convex queries; default tags only on the store's first start.",
  ),
  c(
    "tasksBatch.test.ts",
    "tasksBatch.test.ts",
    "Against the SQLite store; session cases rewritten for day-scheduled tasks.",
  ),
  c(
    "subtasks.test.ts",
    "subtasks.test.ts",
    "Against the SQLite store; undoing a create keeps its number used.",
  ),
  s(
    "types.ts",
    "adapted",
    "Task key prefix is WS; tag colours are theme variables; Sessions stay as types only.",
  ),
  s("model.ts"),
  s(
    "ops.ts",
    "adapted",
    "createTask may name the new task's id, so the page and server agree on it (no temporary ids); updateTask may name the values a typed field replaces. Subtasks carry ids, and single-subtask writes name them.",
  ),
  s("ops.test.ts", "adapted", "Fixture subtasks carry ids."),
  s(
    "tasksModel.ts",
    "adapted",
    "Ties end on creation time, then id (order.ts). Subtask row keys name the subtask's id.",
  ),
  s("tasksModel.test.ts", "adapted", "Fixtures follow the WS prefix."),
  s("tasksOverview.test.ts"),
  s("subtasks.test.ts", "adapted", "Fixture subtasks carry ids."),
  s("parse.ts", "adapted", "Session, length and time tokens stay; the prefix follows types.ts."),
  s("parse.test.ts", "adapted", "Fixtures follow the WS prefix."),
  s("time.ts"),
  s("loadState.ts", "adapted", "Offline wording names Workspace's server."),
  s("loadState.test.ts"),
  s("titleLinks.ts"),
  s("titleLinks.test.ts"),
  s("avatarSize.ts"),
  s("avatarSize.test.ts"),
  s("time.test.ts"),
  s("rowMeta.ts"),
  s("rowMeta.test.ts"),
  s(
    "selection.ts",
    "adapted",
    "Subtask rows are keyed by the subtask's id, not its place, so a pick stays on its subtask when another window adds, removes or moves subtasks.",
  ),
  s(
    "selection.test.ts",
    "adapted",
    "Subtask keys name the subtask's id; a pick stays on its subtask when the list changes.",
  ),
  s(
    "edits.ts",
    "adapted",
    "TAG_COLORS are the theme's terminal hues (bb tokens) instead of fixed OKLCH values.",
  ),
  s("quickAdd.ts", "adapted", "Each subtask it makes gets a new id."),
  s(
    "sync.ts",
    "adapted",
    "Optimistic updates as snapshot-to-snapshot functions instead of Convex's local store; merges sort ties by creation time, then id.",
  ),
  s(
    "documentContent.ts",
    "adapted",
    "Two https checks use startsWith (repo lint); task-key example says WS.",
  ),
  s("notes.test.ts"),
  s("fold.ts"),
  s("fold.test.ts"),
  s("motion.ts"),
  s("toasts.ts"),
  s("toasts.test.ts"),
  s("i18n/index.ts", "adapted", "English only; the other four catalogs stay in yoji."),
  s("i18n/react.ts"),
  s("i18n/rich.ts"),
  s("i18n/nodes.ts"),
  s("i18n/types.ts"),
  s("i18n/locales/index.ts", "adapted", "English only."),
  s("i18n/locales/en/index.ts", "adapted", "Only the time, tasks and shell areas."),
  s("i18n/locales/en/time.ts"),
  s("i18n/locales/en/tasks.ts", "adapted", "yoji's product names removed from the text."),
  s("i18n/locales/en/settings.ts", "adapted", "Only the keys the task views use."),
  s("i18n/locales/en/shell.ts", "adapted", "yoji's product names removed from the text."),
  {
    from: "convex/seed.ts",
    to: "scripts/seed.ts",
    kind: "adapted",
    note: "The sample week, loaded through the plugin's RPC; sessions become days. Test instances only.",
  },
];

function header(file: string, from: string, kind: Kind): string {
  const lines = [
    `Ported from yoji (https://github.com/firecrawl/yoji) at ${YOJI_COMMIT}, ${from}.`,
    `Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.`,
    kind === "verbatim"
      ? "Unchanged apart from this header and formatting."
      : "Changed for bb; PORTING.md says how.",
  ];
  if (file.endsWith(".css")) return `/*\n${lines.map((l) => ` * ${l}`).join("\n")}\n */\n`;
  return lines.map((l) => `// ${l}`).join("\n") + "\n";
}

/** What changed across files: the backend, the data model, the cuts and the checks. Kept here with the table. */
const NOTES = [
  "## Kinds",
  "",
  "- **verbatim:** yoji's file with the licence header added and the repo's formatting applied.",
  "- **adapted:** yoji's file edited in place for bb; the Change column says how.",
  "- **shim:** a small stand-in for a yoji module whose job bb does (Convex, Electron, the tab bar, settings).",
  "",
  "## Backend",
  "",
  "yoji kept its documents in Convex. Workspace keeps the same documents in the plugin's own SQLite through",
  "`bb.storage.database()`: one `documents` table holding each task, project and tag as JSON under its",
  "table-prefixed id, a `counters` table (the task number counter and a revision), and one RPC per write",
  "(`run`, `batch`, `restore`, `project`, `tag`) plus `snapshot` and `changes`. Each write runs yoji's shared `applyOp` rules in one",
  "transaction, bumps the revision and signals `changed` over bb realtime. The page applies the same rules",
  "optimistically and keeps each write pending until a snapshot at or past its revision arrives.",
  "",
  "bb's RPC refuses any input or result holding `undefined`, where Convex dropped such fields, so both sides send",
  "values through a JSON round trip (`src/shared/plain.ts`).",
  "",
  "Undo differs from yoji's on purpose. Each undo entry holds a document as the action found it and as it left it, and",
  "undo reverses only the fields that action changed, keeping any field edited since (yoji put whole documents back,",
  "erasing later edits). A deleted task comes back under its own id. The page picks a new task's id, so a task keeps",
  "one id from the moment it's made, and a write naming a task still being created waits for that create. A bulk step",
  "goes out as one batch, and every write is held to the same limit: at most 400 tasks and 400 ops (src/shared/limits.ts).",
  "",
  "## View changes",
  "",
  "- The page sits in bb's plugin panel and routes `task/<id>` through bb's navigation; Escape and Back return to the",
  "  list. A cold deep link shows a task-page skeleton, then the page, or the Offline card when the server is",
  "  unreachable (yoji's list did the same; its task page drew nothing).",
  "- The keys sheet has two columns: the calendar and agent columns are cut.",
  "- Task notes use yoji's prose rules with list markers restored over bb's Tailwind preflight, a native checklist",
  "  box in bb's accent, and selectable text.",
  "- Below 600px of panel width rows drop their middle columns; below 640px of viewport, modals fit the screen; on",
  "  touch, rows and controls get 44px targets and the context menu keeps clear of the safe areas. yoji never ran",
  "  narrow or on touch.",
  "- Look: yoji's dark neutrals, scrim, shadows, radii and text ladder, each from a bb token (Monokai adds the edge",
  "  and soft-scrim tokens, with bb fallbacks under other themes). bb's accent, status and tag hues and UI font stay.",
  "  Departures: secondary text keeps bb's 55% tier (Monokai's 4.5:1 floor; yoji's is 34%), the toast is solid",
  "  (yoji's blur needs a raw colour mix), and corners over 8px other than pills use bb's 8px. Tomorrow and In",
  "  Progress use the theme's bright yellow, so Today and Tomorrow differ.",
  "- A quick-added task's row is shown and scrolled to without yoji's reveal fill.",
  "- With no project yet, the project row is hidden as in yoji; the header's + starts the first project. On a",
  "  phone the header drops List and Board, which the Display popover also offers.",
  "- yoji `82cfcd4` was reviewed: its changes since `62f6881` are first run, inbox, chats and blossom, all cut here.",
  '- The context menu\'s "Remove from calendar" reads "Clear date": it clears the task\'s day.',
  "",
  "## Data model changes",
  "",
  "- Kept: statuses (including blocked), priority, checklist sub-tasks, tags, length, day, due, owner fields, notes as",
  "  Tiptap JSON, projects, tags with colours, undo entries.",
  "- Task ids read `WS-n` (yoji: `YJ-n`).",
  "- Tag colours come from the theme's ANSI palette tokens instead of fixed hex values.",
  "- One whole snapshot on first read, then only what changed since the revision held (`changes`); yoji's paged",
  "  queries are not ported. Each document and deletion carries the revision that last wrote it.",
  "- English only: the catalogue keeps yoji's English strings; other languages are not ported.",
  "",
  "## Cut",
  "",
  "- Calendar sessions and calendar times: the server refuses an op with a time, and pickers keep only the day of a",
  '  typed time ("fri 2pm" schedules Friday).',
  "- The Slack and Asana inbox and owners from them; the owner picker has no people source.",
  "- The yoji Agent, AI sub-task drafts and the Claude badge, sign-in and accounts.",
  "- Image uploads in notes, the slash menu, format bubble and task mentions (they arrive with Docs).",
  "- Project icons, the sidebar, the tab bar, split view, ⌘K, ⌘J, ⌘\\\\ and the account and settings keys: bb owns them.",
  "",
  "## Checks",
  "",
  "- yoji's tests for the model, quick add, sub-tasks, notes, selection, folding and toasts run here; the table marks",
  "  those adapted to Workspace's names and cuts.",
  "- `.oxlintrc.json` turns off the jsx-a11y interaction rules and the React compiler rules (`refs`, `purity`,",
  "  `set-state-in-effect`, `exhaustive-deps`) for `src/renderer/**`: yoji's views break them by design (rows act on",
  "  clicks and on the page-wide keyboard map), and rewriting them would change the ported behaviour. It also quiets",
  "  the complexity, effect-dependency, index-key and promise warnings in the ported `src/shared/**`, `src/renderer/**`",
  "  and `src/server/undo.ts`, which keep yoji's structure.",
  "- `scripts/port-css.ts` regenerates the stylesheets and fails on a raw colour or a universal-bucket selector.",
  "",
];

/**
 * The verbatim files that differ from yoji's: each is compared with yoji's source plus its header, formatted by the
 * repo's pinned oxfmt and config, as the copy was.
 */
function changedVerbatim(root: string, yoji: string): string[] {
  const repo = join(root, "../..");
  const oxfmt = [
    join(repo, "node_modules/.bin/oxfmt"),
    join(process.env.HOME ?? "", "git/bb-plugins/node_modules/.bin/oxfmt"),
  ].find(existsSync);
  if (!oxfmt) throw new Error("pinned oxfmt not found: run bun install at the repo root");
  const dir = mkdtempSync(
    join(process.env.BB_THREAD_STORAGE ?? process.env.TMPDIR ?? tmpdir(), "port-yoji-"),
  );
  try {
    const copies = FILES.filter((f) => f.kind === "verbatim" && !f.to.endsWith(".css")).map(
      (f, i) => {
        const copy = join(dir, `${i}-${basename(f.to)}`);
        writeFileSync(
          copy,
          header(f.to, f.from, f.kind) + readFileSync(join(yoji, f.from), "utf8"),
        );
        return { f, copy };
      },
    );
    execFileSync(oxfmt, ["-c", join(repo, ".oxfmtrc.json"), ...copies.map((c) => c.copy)], {
      stdio: "ignore",
    });
    return copies
      .filter(
        ({ f, copy }) => readFileSync(copy, "utf8") !== readFileSync(join(root, f.to), "utf8"),
      )
      .map(({ f }) => `${f.to} (marked verbatim, differs from yoji's)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The ported copies whose header doesn't match the kind the table gives them; a note may follow its last line. */
export function staleHeaders(root: string): string[] {
  return FILES.filter((f) => !f.to.endsWith(".css") && existsSync(join(root, f.to)))
    .filter(
      (f) =>
        !readFileSync(join(root, f.to), "utf8").startsWith(header(f.to, f.from, f.kind).trimEnd()),
    )
    .map((f) => f.to);
}

/** Every ported file that disagrees with the table: a header off its kind, or a verbatim copy that isn't yoji's. */
export function disagreeing(root: string, yoji: string): string[] {
  return [...staleHeaders(root), ...changedVerbatim(root, yoji)];
}

function main(yoji: string): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const f of FILES) {
    const target = join(root, f.to);
    // A copy, once made, is edited in place; the stylesheets are scripts/port-css.ts's to write.
    if (f.to.endsWith(".css") || existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, header(f.to, f.from, f.kind) + readFileSync(join(yoji, f.from), "utf8"));
  }
  const stale = disagreeing(root, yoji);
  const rows = FILES.map((f) => `| \`${f.to}\` | \`${f.from}\` | ${f.kind} | ${f.note ?? ""} |`);
  writeFileSync(
    join(root, "PORTING.md"),
    [
      "# Ported from yoji",
      "",
      `Every file below comes from [yoji](https://github.com/firecrawl/yoji) at \`${YOJI_COMMIT}\` (Apache-2.0).`,
      "`scripts/port-yoji.ts` generates this table; edit the notes there.",
      "",
      "| File | yoji source | Kind | Change |",
      "| --- | --- | --- | --- |",
      ...rows,
      "",
      ...NOTES,
    ].join("\n"),
  );
  if (stale.length)
    throw new Error(
      `ported files disagree with the table; fix the file, its header or its kind:\n${stale.join("\n")}`,
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const yoji = process.argv[2];
  if (!yoji) throw new Error("usage: bun scripts/port-yoji.ts <yoji checkout>");
  main(yoji);
}
