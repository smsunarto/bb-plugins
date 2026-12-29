import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { MAX_PROJECT_SCRIPTS, type ProjectScript } from "../../shared/thread-details.ts";
import { isValidPreviewUrl } from "../../shared/script-fields.ts";

const DEFAULT_READ_TIMEOUT_MS = 2_500;
const CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 64;

interface CacheEntry {
  expiresAt: number;
  scripts: ProjectScript[];
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ProjectScript[] | null>>();

export function clearT3JsonCache(): void {
  cache.clear();
  inflight.clear();
}

function joinCheckoutFile(rootPath: string, filename: string): string {
  const usesBackslash = rootPath.includes("\\") && !rootPath.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const trimmed = rootPath.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${filename}`;
}

function slugifyScriptName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base.length > 0 ? `t3-${base}` : "t3-script";
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function allocateUniqueId(rawId: unknown, name: string, seenIds: Set<string>): string {
  const explicit = typeof rawId === "string" ? rawId.trim() : "";
  let id = explicit.length > 0 && explicit.length <= 64 ? explicit : slugifyScriptName(name);
  if (seenIds.has(id)) {
    let suffix = 2;
    while (seenIds.has(`${id.slice(0, 58)}-${suffix}`)) suffix += 1;
    id = `${id.slice(0, 58)}-${suffix}`;
  }
  seenIds.add(id);
  return id;
}

function parseOptionalPreviewUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || !isValidPreviewUrl(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function parseT3ScriptEntry(entry: unknown, seenIds: Set<string>): ProjectScript | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const command = typeof record.command === "string" ? record.command.trim() : "";
  if (!name || name.length > 80 || !command || command.length > 4000) return null;

  const script: ProjectScript = {
    id: allocateUniqueId(record.id, name, seenIds),
    name,
    command,
    source: "t3.json",
  };
  if (typeof record.runOnWorktreeCreate === "boolean") {
    script.runOnWorktreeCreate = record.runOnWorktreeCreate;
  }
  if (typeof record.async === "boolean") script.async = record.async;
  if (typeof record.stopOnSettle === "boolean") script.stopOnSettle = record.stopOnSettle;
  if (typeof record.runOnSettle === "boolean") script.runOnSettle = record.runOnSettle;
  const previewUrl = parseOptionalPreviewUrl(record.previewUrl);
  if (previewUrl) script.previewUrl = previewUrl;
  if (typeof record.autoOpenPreview === "boolean") script.autoOpenPreview = record.autoOpenPreview;
  return script;
}

/**
 * Parse a repo-root `t3.json` document into normalized `ProjectScript` defaults.
 * Unknown fields in `t3.json` (such as T3 Code icons/keybindings) are ignored,
 * and individual malformed script entries are skipped without breaking valid ones.
 */
export function parseT3Json(raw: string): ProjectScript[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const entries = (parsed as { scripts?: unknown }).scripts;
  if (!Array.isArray(entries)) return [];

  const result: ProjectScript[] = [];
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (result.length >= MAX_PROJECT_SCRIPTS) break;
    const script = parseT3ScriptEntry(entry, seenIds);
    if (script) result.push(script);
  }
  return result;
}

/**
 * Merge BB saved scripts over `t3.json` defaults.
 * Inheritance order: saved override (matched by id or normalized name) -> t3.json -> none.
 */
export function mergeProjectScripts(
  saved: readonly ProjectScript[],
  fromT3: readonly ProjectScript[],
): ProjectScript[] {
  if (fromT3.length === 0) return saved.slice(0, MAX_PROJECT_SCRIPTS);
  if (saved.length === 0) return fromT3.slice(0, MAX_PROJECT_SCRIPTS);

  const savedIds = new Set(saved.map((script) => script.id));
  const savedNames = new Set(saved.map((script) => normalizeName(script.name)));
  const merged: ProjectScript[] = [...saved];

  for (const fallback of fromT3) {
    if (merged.length >= MAX_PROJECT_SCRIPTS) break;
    if (savedIds.has(fallback.id) || savedNames.has(normalizeName(fallback.name))) continue;
    merged.push(fallback);
  }

  return merged.slice(0, MAX_PROJECT_SCRIPTS);
}

function safeSdk(bb: BbPluginApi): BbPluginApi["sdk"] | null {
  try {
    return bb.sdk ?? null;
  } catch {
    return null;
  }
}

function evictExpiredCache(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function decodeFileContent(content: string, encoding: "utf8" | "base64"): string {
  return encoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
}

/**
 * Read `<rootPath>/t3.json` on `hostId` with bounded timeout and short TTL cache.
 * A missing file has no scripts; null means that the file could not be read, as
 * when the checkout host is offline.
 */
export async function readT3JsonAtCheckout(
  bb: BbPluginApi,
  target: { hostId: string; rootPath: string },
  options?: { timeoutMs?: number; bypassCache?: boolean },
): Promise<ProjectScript[] | null> {
  const sdk = safeSdk(bb);
  if (!sdk?.files?.read) return [];

  const key = `${target.hostId}\0${target.rootPath}`;
  const now = Date.now();
  if (!options?.bypassCache) {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now) return hit.scripts;
    const pending = inflight.get(key);
    if (pending) return pending;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const load = (async (): Promise<ProjectScript[] | null> => {
    try {
      const response = await sdk.files.read({
        hostId: target.hostId,
        rootPath: target.rootPath,
        path: joinCheckoutFile(target.rootPath, "t3.json"),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!("content" in response) || typeof response.content !== "string") return [];
      const raw = decodeFileContent(response.content, response.contentEncoding);
      const scripts = parseT3Json(raw);
      evictExpiredCache(Date.now());
      cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, scripts });
      return scripts;
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? (error as { status?: unknown }).status
          : undefined;
      if (status === 404) {
        // Remember missing t3.json briefly so repeated opens do not spam the host.
        evictExpiredCache(Date.now());
        cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, scripts: [] });
        return [];
      }
      bb.log?.debug?.(
        `t3.json read skipped for ${target.hostId}:${target.rootPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  })();

  if (!options?.bypassCache) {
    inflight.set(key, load);
    void load.finally(() => {
      if (inflight.get(key) === load) inflight.delete(key);
    });
  }
  return load;
}

/**
 * Resolve `t3.json` defaults for a project (preferring `environmentId`'s checkout
 * when supplied, otherwise the project's default local source), or null when
 * they could not be read.
 */
export async function readT3JsonForProject(
  bb: BbPluginApi,
  projectId: string,
  options?: { environmentId?: string; timeoutMs?: number; bypassCache?: boolean },
): Promise<ProjectScript[] | null> {
  const sdk = safeSdk(bb);
  if (!sdk) return [];

  const timeoutMs = options?.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;

  if (options?.environmentId && sdk.environments?.get) {
    try {
      const env = await sdk.environments.get({
        environmentId: options.environmentId,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (env.status !== "destroyed" && env.hostId && env.path) {
        return await readT3JsonAtCheckout(
          bb,
          { hostId: env.hostId, rootPath: env.path },
          { timeoutMs, bypassCache: options.bypassCache },
        );
      }
    } catch (error) {
      bb.log?.debug?.(
        `t3.json environment lookup skipped for ${options.environmentId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (!sdk.projects?.get) return [];
  try {
    const project = await sdk.projects.get({
      projectId,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const source = project.sources.find((entry) => entry.isDefault) ?? project.sources[0];
    if (!source?.hostId || !source?.path) return [];
    return await readT3JsonAtCheckout(
      bb,
      { hostId: source.hostId, rootPath: source.path },
      { timeoutMs, bypassCache: options?.bypassCache },
    );
  } catch (error) {
    bb.log?.debug?.(
      `t3.json project lookup skipped for ${projectId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
