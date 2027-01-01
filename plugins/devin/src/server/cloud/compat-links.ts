import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CloudError } from "./connection.ts";
import type { Identity } from "./types.ts";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;

// A ticket is durable before spawn. Either the bridge or the spawn response
// can arrive first. The two must agree before any transcript is imported.
export const linkMigration = `
ALTER TABLE cloud_connection ADD COLUMN compatibility INTEGER NOT NULL DEFAULT 0;
CREATE TABLE cloud_link (
  session TEXT PRIMARY KEY,
  thread TEXT UNIQUE,
  ticket TEXT UNIQUE
);
CREATE TABLE cloud_replay_batch (
  thread TEXT PRIMARY KEY,
  after_seq INTEGER NOT NULL,
  ids TEXT NOT NULL
);
`;
const link = z.object({
  session: z.string(),
  thread: z.string().nullable(),
  ticket: z.string().nullable(),
});
const batch = z.object({
  after_seq: z.number(),
  ids: z.string().transform((ids) => z.array(z.string()).parse(JSON.parse(ids))),
});

export function compatLinks(db: Db) {
  const lookup = db.prepare("SELECT * FROM cloud_link WHERE session=?");
  const find = db.prepare("SELECT * FROM cloud_link WHERE thread=?");
  const reserve = db.prepare("INSERT INTO cloud_link (session,ticket) VALUES(?,?)");
  const claim = db.prepare(
    "UPDATE cloud_link SET thread=? WHERE ticket=? AND (thread IS NULL OR thread=?)",
  );
  const draft = db.prepare("INSERT INTO cloud_link (session,thread) VALUES(?,?)");
  const commit = db.prepare("UPDATE cloud_link SET ticket=NULL WHERE thread=?");
  const pending = db.prepare("SELECT after_seq, ids FROM cloud_replay_batch WHERE thread=?");
  const begin = db.prepare("INSERT INTO cloud_replay_batch(thread,after_seq,ids) VALUES(?,?,?)");
  const end = db.prepare("DELETE FROM cloud_replay_batch WHERE thread=?");
  const forget = db.prepare("DELETE FROM cloud_link WHERE thread=?");
  return {
    bySession(id: string) {
      const row = lookup.get(id);
      return row ? link.parse(row) : undefined;
    },
    byThread(id: string) {
      const row = find.get(id);
      return row ? link.parse(row) : undefined;
    },
    reserve(id: string) {
      const ticket = randomUUID();
      reserve.run(id, ticket);
      return ticket;
    },
    claim(ticket: string, thread: string) {
      if (claim.run(thread, ticket, thread).changes !== 1)
        throw new CloudError("This Devin link is missing or already in use.");
      return link.parse(find.get(thread)).session;
    },
    draft({ providerThreadId, threadId }: Identity) {
      draft.run(providerThreadId, threadId);
    },
    linked(thread: string) {
      commit.run(thread);
    },
    pending(thread: string) {
      const row = pending.get(thread);
      return row ? batch.parse(row) : undefined;
    },
    begin(thread: string, after: number, ids: string[]) {
      begin.run(thread, after, JSON.stringify(ids));
    },
    end(thread: string) {
      end.run(thread);
    },
    forget(thread: string) {
      end.run(thread);
      forget.run(thread);
    },
  };
}
export type Links = ReturnType<typeof compatLinks>;
