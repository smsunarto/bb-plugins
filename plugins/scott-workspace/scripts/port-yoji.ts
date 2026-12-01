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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

const c = (name: string, to: string, note: string): Ported => ({
  from: `convex/${name}`,
  to: `src/server/${to}`,
  kind: "adapted",
  note,
});

export const FILES: Ported[] = [
  c(
    "validators.ts",
    "validators.ts",
    "zod schemas in place of Convex validators; no session tables, and no op may name a session or a time.",
  ),
  c(
    "lib.ts",
    "lib.ts",
    "runOps and the counter on SQLite documents (docs.ts); no calendar mirror.",
  ),
  c("undo.ts", "undo.ts", "restoreEntries on SQLite; no sessions."),
  c("tags.ts", "tags.ts", "On SQLite; renames reach tasks only (no sessions)."),
  c("projects.ts", "projects.ts", "On SQLite; no project icons."),
  c("data.ts", "data.ts", "One snapshot read with a revision instead of paged Convex queries."),
  c(
    "tasksBatch.test.ts",
    "tasksBatch.test.ts",
    "Against the SQLite store; session cases rewritten for day-scheduled tasks.",
  ),
  c("subtasks.test.ts", "subtasks.test.ts", "Against the SQLite store."),
  s(
    "types.ts",
    "adapted",
    "Task key prefix is WS; tag colours are theme variables; Sessions stay as types only.",
  ),
  s("model.ts"),
  s("ops.ts"),
  s("ops.test.ts"),
  s("tasksModel.ts"),
  s("tasksModel.test.ts", "adapted", "Fixtures follow the WS prefix."),
  s("tasksOverview.test.ts"),
  s("subtasks.test.ts"),
  s("parse.ts", "adapted", "Session, length and time tokens stay; the prefix follows types.ts."),
  s("parse.test.ts", "adapted", "Fixtures follow the WS prefix."),
  s("time.ts"),
  s("time.test.ts"),
  s("rowMeta.ts"),
  s("rowMeta.test.ts"),
  s("selection.ts"),
  s("selection.test.ts"),
  s("edits.ts"),
  s("quickAdd.ts"),
  s("noteDrafts.ts"),
  s("noteDrafts.test.ts"),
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
  s("i18n/locales/en/shell.ts", "adapted", "yoji's product names removed from the text."),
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

function main(yoji: string): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const f of FILES) {
    const target = join(root, f.to);
    if (existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, header(f.to, f.from, f.kind) + readFileSync(join(yoji, f.from), "utf8"));
  }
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
    ].join("\n"),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const yoji = process.argv[2];
  if (!yoji) throw new Error("usage: bun scripts/port-yoji.ts <yoji checkout>");
  main(yoji);
}
