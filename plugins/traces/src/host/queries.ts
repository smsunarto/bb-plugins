import type { TraceAdapter, TraceEvent, TraceSession } from "../shared/model.ts";
import {
  eventInputSchema,
  eventQuerySchema,
  rawInputSchema,
  sessionQuerySchema,
  type EventDetail,
  type EventPage,
  type RawPage,
  type SessionPage,
} from "../shared/schema.ts";
import type { TraceDb } from "./db.ts";
import { hash, MAX_RECORD_BYTES, readVerifiedSpan } from "./ingest.ts";

type StoredEvent = { summary: string; source_id: string; generation: number };
type Cursor = { revision: number; query: string; key: [number, string] };
type AdapterLookup = { lookup(provider: string): TraceAdapter | undefined };

const BODY_LIMIT = 512 * 1024;

function searchExpression(value: string | undefined): string | null {
  const words = value?.match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 24);
  return words?.length
    ? words.map((word) => `"${word.replaceAll('"', '""')}"*`).join(" AND ")
    : null;
}

function readCursor(db: TraceDb, encoded: string | undefined, query: string): Cursor | null {
  if (!encoded) return null;
  try {
    const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Cursor;
    if (
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      value.revision > db.revision ||
      value.query !== query ||
      !Array.isArray(value.key) ||
      value.key.length !== 2 ||
      !Number.isFinite(value.key[0]) ||
      value.key[0] < 0 ||
      value.key[0] > Number.MAX_SAFE_INTEGER ||
      typeof value.key[1] !== "string" ||
      value.key[1].length > 512
    )
      throw new Error();
    return value;
  } catch {
    throw new Error("Invalid or stale trace cursor. Reload the first page.");
  }
}

function encodeCursor(db: TraceDb, query: string, key: [number, string]): string {
  return Buffer.from(JSON.stringify({ revision: db.revision, query, key })).toString("base64url");
}

function findEvent(db: TraceDb, id: string): TraceEvent | null {
  const row = db
    .prepare(
      "SELECT e.summary FROM events e JOIN sources s ON s.id=e.source_id AND s.visible_generation=e.generation WHERE e.id=?",
    )
    .get(id) as StoredEvent | undefined;
  return row ? (JSON.parse(row.summary) as TraceEvent) : null;
}

function findRelatedEvents(db: TraceDb, event: TraceEvent): TraceEvent[] {
  if (!event.tool?.callId) return [];
  const rows = db
    .prepare(
      "SELECT e.summary FROM events e INDEXED BY events_call JOIN sources s ON s.id=e.source_id AND s.visible_generation=e.generation WHERE e.source_id=? AND e.call_id=? AND e.id!=? ORDER BY e.sequence,e.part LIMIT 20",
    )
    .all(event.sessionId, event.tool.callId, event.id) as Array<{ summary: string }>;
  return rows.map((row) => JSON.parse(row.summary) as TraceEvent);
}

function parseEventBody(
  registry: AdapterLookup,
  event: TraceEvent,
  bytes: Buffer,
): { body: EventDetail["body"]; bodyTruncated: boolean } {
  const span = event.provenance;
  let body: EventDetail["body"] = null;
  try {
    const adapter = registry.lookup(event.provider);
    body =
      adapter?.parse(JSON.parse(bytes.toString("utf8")), {
        path: span.path,
        line: span.line,
      }).events[event.part]?.body ?? null;
  } catch (error) {
    // Lead with the parse error, as the indexed diagnostic does, so the inspector says why.
    const reason = error instanceof Error ? error.message : String(error);
    body = { type: "text", text: `${reason}\n${bytes.toString("utf8")}`, format: "plain" };
  }
  const encoded = JSON.stringify(body);
  const bodyTruncated = Buffer.byteLength(encoded) > BODY_LIMIT;
  if (bodyTruncated) {
    body = {
      type: "text",
      text: Buffer.from(encoded).subarray(0, BODY_LIMIT).toString("utf8"),
      format: "plain",
    };
  }
  return { body, bodyTruncated };
}

export function querySessions(db: TraceDb, input: unknown): SessionPage {
  const args = sessionQuerySchema.parse(input);
  const queryKey = hash(JSON.stringify(["sessions", args.provider, args.query, args.nativeId]));
  const cursor = readCursor(db, args.cursor, queryKey);
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (args.provider) {
    where.push("s.provider=?");
    values.push(args.provider);
  }
  if (args.nativeId) {
    where.push("s.native_id=?");
    values.push(args.nativeId);
  }
  const search = searchExpression(args.query);
  if (search) {
    where.push(
      "s.id IN (SELECT source_id FROM sources_fts WHERE sources_fts MATCH ? UNION SELECT e.source_id FROM events_fts JOIN events e ON e.rowid=events_fts.rowid JOIN sources current ON current.id=e.source_id AND current.visible_generation=e.generation WHERE events_fts MATCH ?)",
    );
    values.push(search, search);
  }
  if (cursor) {
    where.push("(s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))");
    values.push(cursor.key[0], cursor.key[0], cursor.key[1]);
  }
  const rows = db
    .prepare(
      `SELECT s.summary FROM session_sources s ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY s.updated_at DESC,s.id DESC LIMIT ?`,
    )
    .all(...values, args.limit + 1) as Array<{ summary: string }>;
  const items = rows.slice(0, args.limit).map((row) => JSON.parse(row.summary) as TraceSession);
  const last = items.at(-1);
  return {
    schemaVersion: 1,
    items,
    nextCursor:
      rows.length > args.limit && last
        ? encodeCursor(db, queryKey, [last.updatedAt, last.id])
        : null,
    revision: db.revision,
  };
}

export function queryEvents(db: TraceDb, input: unknown): EventPage {
  const args = eventQuerySchema.parse(input);
  const visibleGeneration = db.getVisibleGeneration(args.sessionId);
  const queryKey = hash(
    JSON.stringify([
      "events",
      args.sessionId,
      args.kind,
      args.topic,
      args.query,
      args.includeUsage,
      visibleGeneration,
    ]),
  );
  const cursor = readCursor(db, args.cursor, queryKey);
  const where = ["e.source_id=?", "e.generation=s.visible_generation"];
  const values: Array<string | number> = [args.sessionId];
  if (args.kind) {
    where.push("e.kind=?");
    values.push(args.kind);
  } else if (!args.includeUsage) {
    where.push("e.kind!='usage'");
  }
  if (args.topic) {
    where.push(
      "EXISTS (SELECT 1 FROM event_topics t WHERE t.event_id=e.id AND t.generation=e.generation AND t.topic=?)",
    );
    values.push(args.topic);
  }
  const search = searchExpression(args.query);
  if (search) {
    where.push("e.rowid IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)");
    values.push(search);
  }
  if (cursor) {
    if (!/^\d{8}:[a-f0-9]{64}$/.test(cursor.key[1])) throw new Error("Invalid trace cursor.");
    where.push("(e.sequence,e.part,e.id) > (?,?,?)");
    values.push(cursor.key[0], Number(cursor.key[1].slice(0, 8)), cursor.key[1].slice(9));
  }
  const rows = db
    .prepare(
      `SELECT e.summary FROM events e INDEXED BY ${args.kind ? "events_kind" : "events_timeline"} JOIN sources s ON s.id=e.source_id WHERE ${where.join(" AND ")} ORDER BY e.sequence,e.part,e.id LIMIT ?`,
    )
    .all(...values, args.limit + 1) as Array<{ summary: string }>;
  const items = rows.slice(0, args.limit).map((row) => JSON.parse(row.summary) as TraceEvent);
  const last = items.at(-1);
  return {
    schemaVersion: 1,
    items,
    nextCursor:
      rows.length > args.limit && last
        ? encodeCursor(db, queryKey, [
            last.sequence,
            `${String(last.part).padStart(8, "0")}:${last.id}`,
          ])
        : null,
    revision: db.revision,
  };
}

export async function queryEventDetail(
  db: TraceDb,
  registry: AdapterLookup,
  input: unknown,
  signal?: AbortSignal,
): Promise<EventDetail> {
  const { eventId } = eventInputSchema.parse(input);
  const event = findEvent(db, eventId);
  if (!event) {
    return {
      schemaVersion: 1,
      event: null,
      body: null,
      bodyTruncated: false,
      sourceState: "missing",
      message: "The indexed event no longer exists.",
      related: [],
    };
  }
  const span = event.provenance;
  const result = await readVerifiedSpan(
    span.path,
    { offset: span.byteOffset, length: span.byteLength, hash: span.recordHash },
    0,
    Math.min(span.byteLength, MAX_RECORD_BYTES),
    signal,
  );
  const related = findRelatedEvents(db, event);
  if (result.state !== "available") {
    return {
      schemaVersion: 1,
      event,
      body: null,
      bodyTruncated: false,
      sourceState: result.state,
      message: result.message,
      related,
    };
  }
  if (span.byteLength > MAX_RECORD_BYTES) {
    return {
      schemaVersion: 1,
      event,
      body: { type: "text", text: event.preview, format: "plain" },
      bodyTruncated: true,
      sourceState: "available",
      message: "The record is too large for structured display. Use paged Raw access.",
      related,
    };
  }
  const { body, bodyTruncated } = parseEventBody(registry, event, result.bytes);
  return {
    schemaVersion: 1,
    event,
    body,
    bodyTruncated,
    sourceState: "available",
    message: bodyTruncated
      ? "Structured display was shortened. Raw contains the complete record."
      : null,
    related,
  };
}

export async function queryRawPage(
  db: TraceDb,
  input: unknown,
  signal?: AbortSignal,
): Promise<RawPage> {
  const args = rawInputSchema.parse(input);
  const event = findEvent(db, args.eventId);
  if (!event) {
    return {
      schemaVersion: 1,
      state: "missing",
      base64: "",
      offset: args.offset,
      totalBytes: 0,
      nextOffset: null,
      message: "The indexed event no longer exists.",
    };
  }
  const span = event.provenance;
  if (args.offset > span.byteLength) {
    throw new Error("Raw offset exceeds the source record length.");
  }
  const result = await readVerifiedSpan(
    span.path,
    { offset: span.byteOffset, length: span.byteLength, hash: span.recordHash },
    args.offset,
    args.limit,
    signal,
  );
  const next = args.offset + result.bytes.length;
  return {
    schemaVersion: 1,
    state: result.state,
    base64: result.bytes.toString("base64"),
    offset: args.offset,
    totalBytes: span.byteLength,
    nextOffset: result.state === "available" && next < span.byteLength ? next : null,
    message: result.message,
  };
}
