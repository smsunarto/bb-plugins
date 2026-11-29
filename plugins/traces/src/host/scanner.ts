import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ParsedRecord, TraceAdapter, TraceEvent, TraceSession } from "../shared/model.ts";
import type { SourceStatus } from "../shared/schema.ts";
import type { Source, TraceDb } from "./db.ts";
import {
  discover,
  hash,
  MAX_RECORD_BYTES,
  probes,
  readLines,
  readVerifiedSpan,
  type SourceLine,
} from "./ingest.ts";

type AdapterLookup = { lookup(provider: string): TraceAdapter | undefined };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function diagnostic(message: string, content: string): ParsedRecord {
  return {
    session: {},
    events: [
      {
        kind: "diagnostic",
        role: null,
        title: message,
        preview: content.slice(0, 2048),
        timestamp: null,
        template: "diagnostic",
        nativeId: null,
        parentId: null,
        turnId: null,
        tool: null,
        usage: null,
        evidence: [],
        pointer: "",
        body: { type: "text", text: content, format: "plain" },
      },
    ],
  };
}

async function needsRebuild(
  db: TraceDb,
  previous: Source | undefined,
  info: Stats,
  adapter: TraceAdapter,
  verify: boolean,
  signal: AbortSignal,
): Promise<boolean> {
  if (!previous) return true;
  if (
    previous.adapterVersion !== adapter.version ||
    previous.ino !== info.ino ||
    previous.dev !== info.dev ||
    info.size < previous.offset ||
    info.size < previous.size
  )
    return true;
  if ((await probes(previous.path, previous.offset)) !== previous.probe) return true;
  // Same-size metadata changes are a rewrite signal. Append probes do not prove a stable prefix.
  if (
    info.size === previous.size &&
    (info.mtimeMs !== previous.mtime || info.ctimeMs !== previous.ctime)
  )
    return true;
  if (!verify) return false;
  for (const span of db.iterateSpans(previous.id, previous.generation)) {
    const result = await readVerifiedSpan(previous.path, span, 0, 0, signal);
    if (result.state !== "available") return true;
  }
  return false;
}

function prepareSource({
  id,
  path,
  root,
  adapter,
  previous,
  info,
  rebuild,
}: {
  id: string;
  path: string;
  root: string;
  adapter: TraceAdapter;
  previous?: Source;
  info: Stats;
  rebuild: boolean;
}): Source {
  const generation = rebuild ? (previous?.generation ?? 0) + 1 : previous!.generation;
  const summary: TraceSession = rebuild
    ? {
        id,
        nativeId: null,
        provider: adapter.id,
        title: basename(path, ".jsonl"),
        path,
        cwd: null,
        model: null,
        parentNativeId: null,
        startedAt: null,
        updatedAt: info.mtimeMs,
        eventCount: 0,
        toolCount: 0,
        errorCount: 0,
        topics: [],
        state: "indexing",
      }
    : previous!.summary;
  return {
    id,
    root,
    path,
    provider: adapter.id,
    generation,
    offset: rebuild ? 0 : previous!.offset,
    line: rebuild ? 0 : previous!.line,
    size: info.size,
    mtime: info.mtimeMs,
    ctime: info.ctimeMs,
    ino: info.ino,
    dev: info.dev,
    adapterVersion: adapter.version,
    probe: rebuild ? hash(Buffer.alloc(0)) : previous!.probe,
    summary,
  };
}

async function assertSourceUnchanged(
  path: string,
  before: Stats,
  originalProbe: string,
): Promise<void> {
  const after = await lstat(path);
  if (
    (await probes(path, before.size)) !== originalProbe ||
    after.ino !== before.ino ||
    after.dev !== before.dev ||
    after.size < before.size ||
    (after.size === before.size &&
      (after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs))
  ) {
    throw new Error("Source changed during indexing. Refresh to retry.");
  }
}

function parseLine(source: Source, line: SourceLine, adapter: TraceAdapter): ParsedRecord | null {
  if (!line.bytes) {
    return diagnostic(
      "Oversized source record",
      `This record exceeds ${MAX_RECORD_BYTES / 1024 / 1024} MiB. Read its exact bytes in Raw.`,
    );
  }
  const text = line.bytes.toString("utf8");
  if (!text.trim()) return null;
  try {
    return adapter.parse(JSON.parse(text), { path: source.path, line: line.line });
  } catch (error) {
    return diagnostic("Malformed source record", `${errorMessage(error)}\n${text.slice(0, 2048)}`);
  }
}

function applySessionPatch(source: Source, patch: ParsedRecord["session"]): void {
  if (patch.nativeId) source.summary.nativeId = patch.nativeId;
  if (patch.title && source.summary.title === basename(source.path, ".jsonl"))
    source.summary.title = patch.title;
  if (patch.cwd) source.summary.cwd = patch.cwd;
  if (patch.model) source.summary.model = patch.model;
  if (patch.parentNativeId) source.summary.parentNativeId = patch.parentNativeId;
  if (patch.startedAt !== undefined) {
    source.summary.startedAt =
      source.summary.startedAt === null
        ? patch.startedAt
        : Math.min(source.summary.startedAt, patch.startedAt);
  }
}

function indexLine(db: TraceDb, source: Source, line: SourceLine, adapter: TraceAdapter): void {
  db.upsertSpan(source.id, source.generation, line);
  const parsed = parseLine(source, line, adapter);
  if (!parsed) return;
  applySessionPatch(source, parsed.session);
  parsed.events.forEach(({ body: _body, pointer, ...fields }, part) => {
    const id = hash(`${source.id}\0${line.line}\0${part}\0${line.hash}\0${adapter.version}`);
    const event: TraceEvent = {
      ...fields,
      id,
      sessionId: source.id,
      provider: adapter.id,
      sequence: line.line,
      part,
      provenance: {
        path: source.path,
        line: line.line,
        pointer,
        byteOffset: line.offset,
        byteLength: line.length,
        recordHash: line.hash,
        adapterVersion: adapter.version,
      },
    };
    db.insertEvent(source.id, source.generation, event);
    source.summary.eventCount += 1;
    if (event.kind === "tool_call") source.summary.toolCount += 1;
    if (event.kind === "diagnostic" || event.tool?.status === "error")
      source.summary.errorCount += 1;
    if (event.timestamp !== null)
      source.summary.updatedAt = Math.max(source.summary.updatedAt, event.timestamp);
    source.summary.topics = [
      ...new Set([...source.summary.topics, ...event.evidence.map(({ topic }) => topic)]),
    ];
  });
}

async function indexSource(
  db: TraceDb,
  source: Source,
  visibleGeneration: number,
  visibleSummary: TraceSession,
  adapter: TraceAdapter,
  info: Stats,
  signal: AbortSignal,
): Promise<void> {
  const { id, path, generation } = source;
  const originalProbe = await probes(source.path, info.size);
  db.saveSource(source, visibleGeneration, visibleSummary);
  let batch: SourceLine[] = [];
  let batchBytes = 0;
  let batchStarted = performance.now();
  const flush = async () => {
    if (!batch.length) return;
    const last = batch.at(-1)!;
    const checkpoint = last.offset + last.length;
    const probe = await probes(path, checkpoint);
    signal.throwIfAborted();
    db.transaction(() => {
      for (const line of batch) indexLine(db, source, line, adapter);
      source.offset = checkpoint;
      source.line = last.line;
      source.probe = probe;
      db.saveSource(source, visibleGeneration, visibleSummary);
      db.bump();
    });
    batch = [];
    batchBytes = 0;
    batchStarted = performance.now();
    await setImmediate();
  };
  for await (const line of readLines(path, source.offset, source.line, info.size, signal)) {
    batch.push(line);
    batchBytes += line.length;
    if (
      batch.length >= 500 ||
      batchBytes >= 4 * 1024 * 1024 ||
      performance.now() - batchStarted >= 20
    )
      await flush();
  }
  await flush();
  await assertSourceUnchanged(path, info, originalProbe);
  source = { ...source, probe: await probes(path, source.offset) };
  source.summary.state = "ready";
  db.transaction(() => {
    db.saveSource(source, generation, source.summary);
    db.pruneOldGenerations(id, generation);
    db.bump();
  });
}

async function indexFile(
  db: TraceDb,
  path: string,
  root: string,
  adapter: TraceAdapter,
  verify: boolean,
  signal: AbortSignal,
): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) return;
  const id = hash(`${adapter.id}\0${path}`);
  const row = db.getSource(id);
  const previous = row ? (JSON.parse(row.data) as Source) : undefined;
  const rebuild = await needsRebuild(db, previous, info, adapter, verify, signal);
  if (
    previous &&
    !rebuild &&
    previous.offset === info.size &&
    row?.visible_generation === previous.generation
  ) {
    db.setSourceState(id, "ready");
    return;
  }
  const oldSummary = row ? (JSON.parse(row.summary) as TraceSession) : undefined;
  const source = prepareSource({ id, path, root, adapter, previous, info, rebuild });
  const { generation, summary } = source;
  const visibleGeneration = row?.visible_generation ?? generation;
  const visibleSummary = visibleGeneration === generation ? summary : oldSummary!;
  try {
    await indexSource(db, source, visibleGeneration, visibleSummary, adapter, info, signal);
  } catch (error) {
    if (row && !rebuild) db.rollbackAppend(row);
    throw error;
  }
}

export async function scanRoot(
  db: TraceDb,
  registry: AdapterLookup,
  root: SourceStatus,
  verify: boolean,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  root.state = "scanning";
  root.message = null;
  const seen = new Set<string>();
  try {
    const adapter = registry.lookup(root.provider);
    if (!adapter) throw new Error(`Unsupported provider: ${root.provider}`);
    for await (const path of discover(root.path, signal, (candidate) =>
      adapter.accepts(candidate),
    )) {
      const id = hash(`${adapter.id}\0${path}`);
      seen.add(id);
      try {
        await indexFile(db, path, root.path, adapter, verify, signal);
      } catch (error) {
        signal.throwIfAborted();
        db.setSourceState(id, "error");
        root.message = `Some source files could not be indexed: ${errorMessage(error)}`;
      }
    }
    const existing = db.listSourceIdsForRoot(root.provider, root.path);
    for (const item of existing) if (!seen.has(item.id)) db.setSourceState(item.id, "missing");
    root.state = root.message ? "error" : "ready";
  } catch (error) {
    signal.throwIfAborted();
    root.state = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "error";
    root.message = errorMessage(error);
    // Cached rows survive an unreadable or missing root. Absence was not established.
  }
  root.fileCount = seen.size;
}
