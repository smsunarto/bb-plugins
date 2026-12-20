import { isDeepStrictEqual } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { templateContract, type changeSchema } from "./contract";
import { editedMentions, normalizeEntry, type PromptStashEntry } from "./store";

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
    const draft = normalizeEntry(input)!;
    if (insert.run(draft.id, JSON.stringify(draft)).changes) return 1;
    const row = read.get(draft.id) as { payload: string } | undefined;
    if (!row) return 0;
    const stored = JSON.parse(row.payload) as PromptStashEntry;
    return stored.title === draft.title &&
      stored.text === draft.text &&
      isDeepStrictEqual(stored.mentions, draft.mentions) &&
      isDeepStrictEqual(stored.attachments, draft.attachments)
      ? 1
      : 0;
  }
  const changeTemplates = db.transaction((change: z.infer<typeof changeSchema>) => {
    if (change.type === "save") return saveDraft(change.entries[0]);
    if (change.type === "add") {
      let added = 0;
      for (const entry of [...change.entries].reverse()) {
        const normalized = normalizeEntry(entry)!;
        added += insert.run(entry.id, JSON.stringify(normalized)).changes;
      }
      return added;
    }
    const row = read.get(change.id) as { payload: string } | undefined;
    if (!row) throw new Error("Template was deleted.");
    const entry = JSON.parse(row.payload) as PromptStashEntry;
    if (entry.revision !== change.revision)
      throw new Error("Template changed. Reopen it to see the latest version.");
    if (change.type === "delete") return write.run(null, change.id).changes;
    if (!change.text.trim() && !entry.attachments.length) throw new Error("Enter a prompt.");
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
      ).map((row) => JSON.parse(row.payload) as PromptStashEntry),
    changeTemplates,
    importTemplates(items: { title: string; text: string }[]) {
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

export function registerTemplates(bb: BbPluginApi) {
  const library = templateLibrary(bb.storage.database());
  function notify(count: number) {
    if (count) bb.rpc.experimental_invalidate(["templates"]);
    return count;
  }
  bb.rpc.register(templateContract, {
    templates: async () => library.templates(),
    changeTemplates: async (change) => notify(library.changeTemplates(change)),
    importTemplates: async (items) => notify(library.importTemplates(items)),
  });
}
