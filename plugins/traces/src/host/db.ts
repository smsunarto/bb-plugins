import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { TraceEvent, TraceSession } from "../shared/model.ts";
import type { SourceLine } from "./ingest.ts";

export type Source = {
  id: string;
  root: string;
  path: string;
  provider: string;
  generation: number;
  offset: number;
  line: number;
  size: number;
  mtime: number;
  ctime: number;
  ino: number;
  dev: number;
  adapterVersion: number;
  probe: string;
  summary: TraceSession;
};

export type StoredSource = {
  data: string;
  summary: string;
  visible_generation: number;
};

export type StoredSpan = {
  offset: number;
  length: number;
  hash: string;
};

export const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT OR IGNORE INTO meta VALUES ('version', ${SCHEMA_VERSION}), ('revision', 0);
  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, path TEXT NOT NULL, root TEXT NOT NULL,
    data TEXT NOT NULL, summary TEXT NOT NULL, visible_generation INTEGER NOT NULL,
    native_id TEXT, updated_at REAL NOT NULL, state TEXT NOT NULL,
    UNIQUE(provider, path)
  );
  CREATE INDEX IF NOT EXISTS sources_recent ON sources(updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sources_provider_recent ON sources(provider, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sources_native ON sources(native_id);
  CREATE TABLE IF NOT EXISTS spans (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, line INTEGER NOT NULL, offset INTEGER NOT NULL,
    length INTEGER NOT NULL, hash TEXT NOT NULL,
    PRIMARY KEY(source_id, generation, line)
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL, sequence INTEGER NOT NULL, part INTEGER NOT NULL,
    kind TEXT NOT NULL, call_id TEXT, topics TEXT NOT NULL, summary TEXT NOT NULL,
    PRIMARY KEY(id, generation)
  );
  CREATE INDEX IF NOT EXISTS events_timeline ON events(source_id, generation, sequence, part, id);
  CREATE INDEX IF NOT EXISTS events_kind ON events(source_id, generation, kind, sequence, part);
  CREATE INDEX IF NOT EXISTS events_call ON events(source_id, generation, call_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(event_id UNINDEXED, generation UNINDEXED, search);
  CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(source_id UNINDEXED, search);
  CREATE TABLE IF NOT EXISTS event_topics (
    event_id TEXT NOT NULL, source_id TEXT NOT NULL, generation INTEGER NOT NULL,
    topic TEXT NOT NULL, sequence INTEGER NOT NULL, part INTEGER NOT NULL,
    PRIMARY KEY(event_id,generation,topic)
  );
  CREATE INDEX IF NOT EXISTS event_topics_filter ON event_topics(source_id,generation,topic,sequence,part,event_id);
  -- A moved session leaves a cached source at its old path. Keep that cache
  -- addressable by event ID, but list only its available continuation.
  -- Native IDs alone are not enough: distinct traces can reuse them.
  CREATE VIEW IF NOT EXISTS session_sources AS
    SELECT original.* FROM sources original
    WHERE original.state != 'missing' OR NOT EXISTS (
      SELECT 1 FROM sources replacement
      WHERE replacement.provider = original.provider
        AND replacement.native_id = original.native_id
        AND replacement.state = 'ready'
        AND EXISTS (
          SELECT 1 FROM spans old
          WHERE old.source_id = original.id AND old.generation = original.visible_generation
        )
        AND NOT EXISTS (
          SELECT 1 FROM spans old
          LEFT JOIN spans current
            ON current.source_id = replacement.id
            AND current.generation = replacement.visible_generation
            AND current.line = old.line
          WHERE old.source_id = original.id AND old.generation = original.visible_generation
            AND (current.hash IS NULL OR current.hash != old.hash OR current.length != old.length)
        )
    );
`;

/** Owns the SQLite database, prepared statement cache, and index write mutations. */
export class TraceDb {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private cachedCounts: { revision: number; sessions: number; events: number } | undefined;

  constructor(sqlitePath: string) {
    this.db = new DatabaseSync(sqlitePath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA_SQL);
    const version = this.prepare("SELECT value FROM meta WHERE key = 'version'").get() as {
      value: number;
    };
    if (version.value !== SCHEMA_VERSION) throw new Error("Unsupported trace index version.");
  }

  prepare(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) return existing;
    const statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }

  transaction(action: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      action();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get revision(): number {
    return (
      this.prepare("SELECT value FROM meta WHERE key = 'revision'").get() as { value: number }
    ).value;
  }

  bump(): void {
    this.prepare("UPDATE meta SET value = value + 1 WHERE key = 'revision'").run();
  }

  getLastScanAt(): number | null {
    const lastScan = this.prepare("SELECT value FROM meta WHERE key = 'last_scan'").get() as
      | { value: number }
      | undefined;
    return lastScan?.value ?? null;
  }

  setLastScanAt(timestamp: number): void {
    this.prepare("INSERT OR REPLACE INTO meta VALUES ('last_scan', ?)").run(timestamp);
  }

  counts(): { revision: number; sessions: number; events: number } {
    const revision = this.revision;
    if (this.cachedCounts?.revision !== revision) {
      const counts = this.prepare(
        "SELECT count(*) AS sessions, coalesce(sum(json_extract(summary, '$.eventCount')), 0) AS events FROM session_sources",
      ).get() as { sessions: number; events: number };
      this.cachedCounts = { revision, ...counts };
    }
    return this.cachedCounts;
  }

  getSource(id: string): StoredSource | undefined {
    return this.prepare("SELECT data,summary,visible_generation FROM sources WHERE id=?").get(
      id,
    ) as StoredSource | undefined;
  }

  getVisibleGeneration(id: string): number | undefined {
    const row = this.prepare("SELECT visible_generation FROM sources WHERE id=?").get(id) as
      | { visible_generation: number }
      | undefined;
    return row?.visible_generation;
  }

  listSourceIdsForRoot(provider: string, root: string): Array<{ id: string }> {
    return this.prepare("SELECT id FROM sources WHERE provider=? AND root=?").all(
      provider,
      root,
    ) as Array<{ id: string }>;
  }

  pruneUnconfiguredSources(configured: ReadonlySet<string>): void {
    this.transaction(() => {
      const cached = this.prepare("SELECT id,provider,root FROM sources").all() as Array<{
        id: string;
        provider: string;
        root: string;
      }>;
      for (const source of cached) {
        if (configured.has(`${source.provider}\0${source.root}`)) continue;
        this.prepare(
          "DELETE FROM events_fts WHERE rowid IN (SELECT rowid FROM events WHERE source_id=?)",
        ).run(source.id);
        this.prepare("DELETE FROM sources_fts WHERE source_id=?").run(source.id);
        this.prepare("DELETE FROM event_topics WHERE source_id=?").run(source.id);
        this.prepare("DELETE FROM sources WHERE id=?").run(source.id);
      }
      this.bump();
    });
  }

  setSourceState(id: string, state: TraceSession["state"]): void {
    const row = this.prepare("SELECT summary FROM sources WHERE id=?").get(id) as
      | { summary: string }
      | undefined;
    if (!row) return;
    const summary = JSON.parse(row.summary) as TraceSession;
    if (summary.state === state) return;
    summary.state = state;
    this.prepare("UPDATE sources SET summary=?, state=? WHERE id=?").run(
      JSON.stringify(summary),
      state,
      id,
    );
    this.bump();
  }

  saveSource(source: Source, visibleGeneration: number, visibleSummary: TraceSession): void {
    this.prepare(`INSERT INTO sources(id,provider,path,root,data,summary,visible_generation,native_id,updated_at,state)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      root=excluded.root,data=excluded.data,summary=excluded.summary,visible_generation=excluded.visible_generation,
      native_id=excluded.native_id,updated_at=excluded.updated_at,state=excluded.state`).run(
      source.id,
      source.provider,
      source.path,
      source.root,
      JSON.stringify(source),
      JSON.stringify(visibleSummary),
      visibleGeneration,
      visibleSummary.nativeId,
      visibleSummary.updatedAt,
      visibleSummary.state,
    );
    this.prepare("DELETE FROM sources_fts WHERE source_id=?").run(source.id);
    this.prepare("INSERT INTO sources_fts(source_id,search) VALUES (?,?)").run(
      source.id,
      [
        visibleSummary.title,
        visibleSummary.cwd,
        visibleSummary.model,
        visibleSummary.nativeId,
        visibleSummary.path,
      ]
        .filter(Boolean)
        .join(" ")
        .slice(0, 8192),
    );
  }

  rollbackAppend(row: StoredSource): void {
    const previous = JSON.parse(row.data) as Source;
    this.transaction(() => {
      this.prepare(
        "DELETE FROM events_fts WHERE rowid IN (SELECT rowid FROM events WHERE source_id=? AND generation=? AND sequence>?)",
      ).run(previous.id, previous.generation, previous.line);
      this.prepare(
        "DELETE FROM event_topics WHERE source_id=? AND generation=? AND sequence>?",
      ).run(previous.id, previous.generation, previous.line);
      this.prepare("DELETE FROM events WHERE source_id=? AND generation=? AND sequence>?").run(
        previous.id,
        previous.generation,
        previous.line,
      );
      this.prepare("DELETE FROM spans WHERE source_id=? AND generation=? AND line>?").run(
        previous.id,
        previous.generation,
        previous.line,
      );
      this.saveSource(previous, row.visible_generation, JSON.parse(row.summary) as TraceSession);
      this.bump();
    });
  }

  pruneOldGenerations(sourceId: string, keepGeneration: number): void {
    this.prepare(
      "DELETE FROM events_fts WHERE rowid IN (SELECT rowid FROM events WHERE source_id=? AND generation!=?)",
    ).run(sourceId, keepGeneration);
    this.prepare("DELETE FROM events WHERE source_id=? AND generation!=?").run(
      sourceId,
      keepGeneration,
    );
    this.prepare("DELETE FROM spans WHERE source_id=? AND generation!=?").run(
      sourceId,
      keepGeneration,
    );
    this.prepare("DELETE FROM event_topics WHERE source_id=? AND generation!=?").run(
      sourceId,
      keepGeneration,
    );
  }

  iterateSpans(sourceId: string, generation: number): IterableIterator<StoredSpan> {
    return this.prepare(
      "SELECT offset,length,hash FROM spans WHERE source_id=? AND generation=? ORDER BY line",
    ).iterate(sourceId, generation) as IterableIterator<StoredSpan>;
  }

  upsertSpan(sourceId: string, generation: number, line: SourceLine): void {
    this.prepare("INSERT OR REPLACE INTO spans VALUES (?,?,?,?,?,?)").run(
      sourceId,
      generation,
      line.line,
      line.offset,
      line.length,
      line.hash,
    );
  }

  insertEvent(sourceId: string, generation: number, event: TraceEvent): void {
    const topics = [...new Set(event.evidence.map(({ topic }) => topic))];
    const inserted = this.prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?)").run(
      event.id,
      sourceId,
      generation,
      event.sequence,
      event.part,
      event.kind,
      event.tool?.callId ?? null,
      JSON.stringify(topics),
      JSON.stringify(event),
    );
    this.prepare("INSERT INTO events_fts(rowid,event_id,generation,search) VALUES (?,?,?,?)").run(
      inserted.lastInsertRowid,
      event.id,
      generation,
      [event.title, event.preview, event.tool?.name, ...event.evidence.map(({ label }) => label)]
        .filter(Boolean)
        .join(" ")
        .slice(0, 4096),
    );
    this.prepare("DELETE FROM event_topics WHERE event_id=? AND generation=?").run(
      event.id,
      generation,
    );
    for (const topic of topics) {
      this.prepare("INSERT INTO event_topics VALUES (?,?,?,?,?,?)").run(
        event.id,
        sourceId,
        generation,
        topic,
        event.sequence,
        event.part,
      );
    }
  }

  close(): void {
    this.db.close();
  }
}
