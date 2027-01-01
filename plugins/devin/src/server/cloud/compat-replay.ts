import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Delta, Transcript } from "./types.ts";

// Quotes, lists and footnotes can introduce blocks. Keep the prefix on one
// line, so a run of Unicode line separators isn't rescanned at every anchor.
const prefix =
  /(?:[^\S\r\n\u2028\u2029]|[>+*-]|\d{1,9}[.)]|\[\^(?:\\.|[^\]\\\r\n\u2028\u2029])+\]:)*/;
const marker = /:{2,}(?=[a-z])(?!\w+::)|(?:`{3,}|~{3,})[ \t]*/;
const blockStart = new RegExp("^(" + prefix.source + ")(" + marker.source + ")", "gim");

// BB 0.52.1 treats history like a live reply. Markdown and thread.idle
// listeners disagree on fence boundaries, so protect each block independently.
// A leading dot keeps a fence's language visible but outside SDK registrations.
function historyText(text: string) {
  return text.replace(blockStart, (start: string, before: string, mark: string, offset: number) => {
    if (mark.startsWith(":")) return before + mark.replaceAll(":", "\\:");
    const next = text[offset + start.length];
    return next && next !== "\n" && next !== "\r" ? start + "." : start;
  });
}

// Only offer the caller IDs that will produce items. Empty text cannot
// settle an assistant item and invalidates the whole batch for input.provider.
function replayable(entries: readonly Transcript[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.id) || (entry.role !== "tool" && !entry.text.trim())) return false;
    seen.add(entry.id);
    return true;
  });
}

export function historyDeltas(entries: readonly Transcript[]): Delta[] {
  const page = replayable(entries);
  if (!page.length) return [];
  const deltas: Delta[] = [{ kind: "turn.open" }];
  for (const entry of page.sort((a, b) => a.createdAt - b.createdAt)) {
    if (entry.role === "user") {
      const author = entry.author
        ?.slice(0, 512)
        .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
        .trim()
        .replace(/[\\`*[\]<>#]/g, "\\$&");
      const text = author ? author + " · " + entry.text : entry.text;
      // BB mints the user ID and hides a leading [bb…] as a system prefix.
      deltas.push({ kind: "input.provider", text: text.replace(/^\[bb/, "\\[bb") });
      continue;
    }
    // Let the assembler mint a fresh ID for an invalid delta key instead
    // of mapping two different remote IDs to the same sanitized string.
    const key = entry.id && !entry.id.includes("\u001f") ? { providerItemId: entry.id } : {};
    if (entry.role === "assistant") {
      deltas.push(
        { kind: "item.open", key, item: { type: "agentMessage", text: "" } },
        { kind: "item.textClose", key, channel: "agentMessage", text: historyText(entry.text) },
      );
    } else {
      const item = { type: "tool" as const, tool: entry.name.trim() || "Devin tool" };
      deltas.push(
        { kind: "item.open", key, item },
        { kind: "item.close", key, item, status: entry.status, resultText: entry.result },
      );
    }
  }
  deltas.push({ kind: "turn.boundary", status: "completed" });
  return deltas;
}

export const replayMigration = `
CREATE TABLE cloud_replay (
  thread TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (thread, source)
) WITHOUT ROWID;
`;

export function replayJournal(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const known = db.prepare("SELECT 1 FROM cloud_replay WHERE thread=? AND source=?");
  const insert = db.prepare(
    "INSERT INTO cloud_replay(thread,source) VALUES(?,?) ON CONFLICT DO NOTHING",
  );
  const remove = db.prepare("DELETE FROM cloud_replay WHERE thread=?");
  const save = db.transaction((threadId: string, ids: readonly string[]) => {
    for (const id of ids) insert.run(threadId, id);
  });
  return {
    // emit() queues the events. Only remember them once BB confirms storage.
    unseen(threadId: string, entries: readonly Transcript[]): Transcript[] {
      return replayable(entries).filter(({ id }) => !known.get(threadId, id));
    },
    remember(threadId: string, ids: readonly string[]): void {
      if (ids.length) save(threadId, ids);
    },
    forget(threadId: string): void {
      remove.run(threadId);
    },
  };
}
