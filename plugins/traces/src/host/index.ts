import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { TraceAdapter } from "../shared/model.ts";
import { builtinAdapters, createAdapterRegistry } from "../shared/providers/index.ts";
import {
  configureInputSchema,
  scanInputSchema,
  type EventDetail,
  type EventPage,
  type RawPage,
  type SessionPage,
  type SourceRoot,
  type SourceStatus,
  type TraceStatus,
} from "../shared/schema.ts";
import { TraceDb } from "./db.ts";
import { queryEventDetail, queryEvents, queryRawPage, querySessions } from "./queries.ts";
import { scanRoot } from "./scanner.ts";

type ScanOptions = { verify?: boolean; signal?: AbortSignal };

/** Owns the host's derived index. Source files are always read-only. */
export class TraceIndex {
  private readonly db: TraceDb;
  private readonly registry;
  private readonly configPath: string;
  private roots: SourceStatus[];
  private scanPromise: Promise<void> | null = null;
  private scanAbort: AbortController | null = null;
  private configureChain: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private lastScanAt: number | null = null;
  private lastError: string | null = null;
  private closed = false;

  constructor(options: {
    dataDir: string;
    adapters?: readonly TraceAdapter[];
    home?: string;
    env?: Readonly<Record<string, string | undefined>>;
    roots?: SourceRoot[];
  }) {
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    this.registry = createAdapterRegistry(options.adapters ?? builtinAdapters);
    this.configPath = join(options.dataDir, "sources.json");
    let roots = options.roots;
    if (!roots) {
      try {
        roots = configureInputSchema.parse(JSON.parse(readFileSync(this.configPath, "utf8"))).roots;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          this.lastError = "Could not read saved source configuration.";
      }
    }
    roots ??= this.registry
      .list()
      .flatMap((adapter) =>
        adapter
          .roots(options.home ?? homedir(), options.env ?? process.env)
          .map((path) => ({ provider: adapter.id, path, enabled: true })),
      );
    this.roots = this.sourceStatuses(roots);
    this.db = new TraceDb(join(options.dataDir, "traces.sqlite"));
    this.lastScanAt = this.db.getLastScanAt();
  }

  private sourceStatuses(roots: SourceRoot[]): SourceStatus[] {
    const unique = new Map<string, SourceStatus>();
    for (const root of roots) {
      if (!isAbsolute(root.path)) throw new Error("Source roots must be absolute paths.");
      if (!this.registry.lookup(root.provider))
        throw new Error(`Unsupported trace provider: ${root.provider}`);
      const path = resolve(root.path);
      unique.set(`${root.provider}:${path}`, {
        ...root,
        path,
        state: root.enabled ? "ready" : "disabled",
        message: null,
        fileCount: 0,
      });
    }
    return [...unique.values()];
  }

  status(): TraceStatus {
    const { revision, sessions, events } = this.db.counts();
    return {
      schemaVersion: 1,
      providers: this.registry.list().map(({ id, label, version }) => ({ id, label, version })),
      roots: this.roots.map((root) => ({ ...root })),
      sessions,
      events,
      scanning: this.scanPromise !== null,
      lastScanAt: this.lastScanAt,
      lastError: this.lastError,
      revision,
    };
  }

  configureSources(input: unknown): Promise<TraceStatus> {
    const next = this.configureChain.then(() => this.applyConfigureSources(input));
    this.configureChain = next.catch(() => undefined);
    return next;
  }

  private async applyConfigureSources(input: unknown): Promise<TraceStatus> {
    const roots = this.sourceStatuses(configureInputSchema.parse(input).roots);
    this.scanAbort?.abort();
    if (this.scanPromise) await this.scanPromise.catch(() => undefined);
    const temporary = `${this.configPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(
        temporary,
        JSON.stringify({
          roots: roots.map(({ provider, path, enabled }) => ({ provider, path, enabled })),
        }),
        { mode: 0o600 },
      );
      renameSync(temporary, this.configPath);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    this.roots = roots;
    const configured = new Set(roots.map((root) => `${root.provider}\0${root.path}`));
    this.db.pruneUnconfiguredSources(configured);
    return this.status();
  }

  scan(options: ScanOptions = {}): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Trace index is closed."));
    if (this.scanPromise) return this.scanPromise;
    const { verify } = scanInputSchema.parse({ verify: options.verify });
    this.scanAbort = new AbortController();
    const signals = [this.lifetime.signal, this.scanAbort.signal];
    if (options.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    this.scanPromise = this.scanSources(verify, signal).finally(() => {
      this.scanPromise = null;
      this.scanAbort = null;
    });
    return this.scanPromise;
  }

  private async scanSources(verify: boolean, signal: AbortSignal): Promise<void> {
    this.lastError = null;
    for (const root of this.roots) {
      if (!root.enabled) continue;
      await scanRoot(this.db, this.registry, root, verify, signal);
      if (root.state === "error") this.lastError = root.message;
    }
    this.lastScanAt = Date.now();
    this.db.setLastScanAt(this.lastScanAt);
  }

  sessions(input: unknown): SessionPage {
    return querySessions(this.db, input);
  }

  events(input: unknown): EventPage {
    return queryEvents(this.db, input);
  }

  event(input: unknown, signal?: AbortSignal): Promise<EventDetail> {
    return queryEventDetail(this.db, this.registry, input, signal);
  }

  raw(input: unknown, signal?: AbortSignal): Promise<RawPage> {
    return queryRawPage(this.db, input, signal);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    await this.scanPromise?.catch(() => undefined);
    this.db.close();
  }
}
