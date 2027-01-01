import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Context, Effect, Layer, Schema } from "effect";
import type { TemplateChange, TemplateImport } from "../contract/templates";
import {
  editedMentions,
  normalizeEntry,
  validMentions,
  type PromptStashEntry,
} from "../core/templates";
import { Bb } from "./bb";

/** The library cannot make this change; `message` tells the person why. */
export class TemplateRefused extends Schema.TaggedError<TemplateRefused>()("TemplateRefused", {
  message: Schema.String,
}) {}

function storedTemplate(payload: string): PromptStashEntry {
  const entry = JSON.parse(payload) as PromptStashEntry;
  // Older templates may carry invalid offsets. Preserve the text and revision.
  return { ...entry, mentions: validMentions(entry.mentions, entry.text) };
}

function checkedDraft(input: PromptStashEntry) {
  const draft = normalizeEntry(input);
  if (!draft || draft.mentions.length !== input.mentions.length)
    throw new TemplateRefused({ message: "Invalid template mention range." });
  return draft;
}

/**
 * The saved prompts in the plugin's SQLite database. Each change is one synchronous transaction, so
 * a refusal thrown inside it leaves the library as it was.
 */
export function templateLibrary(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  // Keep only the id after deletion so delayed migration retries cannot resurrect it.
  db.exec("CREATE TABLE IF NOT EXISTS prompt_templates(id TEXT PRIMARY KEY, payload TEXT)");
  const insert = db.prepare("INSERT OR IGNORE INTO prompt_templates VALUES (?, ?)");
  const read = db.prepare(
    "SELECT payload FROM prompt_templates WHERE id=? AND payload IS NOT NULL",
  );
  const write = db.prepare("UPDATE prompt_templates SET payload=? WHERE id=?");
  // A save acknowledges a matching live row, not just a previously seen id.
  // Batch imports and migration still skip all prior ids, including tombstones.
  function saveDraft(input: PromptStashEntry) {
    const draft = checkedDraft(input);
    if (insert.run(draft.id, JSON.stringify(draft)).changes) return 1;
    const row = read.get(draft.id) as { payload: string } | undefined;
    if (!row) return 0;
    const stored = storedTemplate(row.payload);
    return stored.title === draft.title &&
      stored.text === draft.text &&
      isDeepStrictEqual(stored.mentions, draft.mentions) &&
      isDeepStrictEqual(stored.attachments, draft.attachments)
      ? 1
      : 0;
  }
  const changeTemplates = db.transaction((change: TemplateChange) => {
    if (change.type === "save") return saveDraft(change.entries[0]);
    if (change.type === "add") {
      let added = 0;
      for (const entry of [...change.entries].reverse()) {
        const normalized = checkedDraft(entry);
        added += insert.run(entry.id, JSON.stringify(normalized)).changes;
      }
      return added;
    }
    const row = read.get(change.id) as { payload: string } | undefined;
    if (!row) throw new TemplateRefused({ message: "Template was deleted." });
    const entry = storedTemplate(row.payload);
    if (entry.revision !== change.revision)
      throw new TemplateRefused({
        message: "Template changed. Reopen it to see the latest version.",
      });
    if (change.type === "delete") return write.run(null, change.id).changes;
    if (!change.text.trim() && !entry.attachments.length)
      throw new TemplateRefused({ message: "Enter a prompt." });
    return write.run(
      JSON.stringify({
        ...entry,
        title: change.title,
        text: change.text,
        mentions: editedMentions(entry, change.text),
        revision: entry.revision + 1,
      }),
      entry.id,
    ).changes;
  });
  return {
    templates: () =>
      (
        db
          .prepare(
            "SELECT payload FROM prompt_templates WHERE payload IS NOT NULL ORDER BY rowid DESC",
          )
          .all() as { payload: string }[]
      ).map((row) => storedTemplate(row.payload)),
    changeTemplates,
    importTemplates(items: readonly TemplateImport[]) {
      return changeTemplates({
        type: "add",
        entries: items.map(({ title, text }) => ({
          id:
            "import-" +
            createHash("sha256")
              .update(JSON.stringify([title, text]))
              .digest("hex"),
          title,
          text,
          revision: 0,
          createdAt: Date.now(),
          mentions: [],
          attachments: [],
          context: { scopeKind: "new-thread" as const },
        })),
      });
    },
  };
}

type Library = ReturnType<typeof templateLibrary>;

/** The template library as the plugin serves it: a change that lands refreshes every open picker. */
export class Templates extends Context.Service<
  Templates,
  {
    readonly list: Effect.Effect<PromptStashEntry[]>;
    /** How many templates the change touched. */
    readonly change: (change: TemplateChange) => Effect.Effect<number, TemplateRefused>;
    readonly import: (items: readonly TemplateImport[]) => Effect.Effect<number, TemplateRefused>;
  }
>()("t3-composer/server/Templates") {
  static readonly layer = Layer.effect(
    Templates,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const library = yield* Effect.sync(() => templateLibrary(bb.storage.database()));

      const write = (work: (library: Library) => number) =>
        Effect.suspend(() => {
          try {
            const count = work(library);
            if (count) bb.rpc.experimental_invalidate(["templates"]);
            return Effect.succeed(count);
          } catch (error) {
            return error instanceof TemplateRefused ? Effect.fail(error) : Effect.die(error);
          }
        });

      return Templates.of({
        list: Effect.sync(() => library.templates()),
        change: (change) => write((templates) => templates.changeTemplates(change)),
        import: (items) => write((templates) => templates.importTemplates(items)),
      });
    }),
  );
}
