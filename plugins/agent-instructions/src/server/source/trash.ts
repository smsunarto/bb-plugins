import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../../files/json.ts";

export type TrashKind = "doc" | "skill" | "rule";

export type TrashMeta = {
  kind: TrashKind;
  key: string;
  name: string;
  at: number;
  /** Why bb deleted it, when nobody asked for it. */
  reason?: string;
  fileName: string;
};

export type TrashPayload =
  | {
      kind: "doc" | "rule";
      key: string;
      name: string;
      at: number;
      reason?: string;
      rawBase64: string;
    }
  | {
      kind: "skill";
      key: string;
      name: string;
      at: number;
      enabled: boolean;
      files: { path: string; executable: boolean; base64: string }[];
    };

const isTrashKind = (kind: unknown): kind is TrashKind =>
  kind === "doc" || kind === "skill" || kind === "rule";

function trashFileName(kind: TrashKind, key: string): string {
  return `${kind}--${encodeURIComponent(key)}.json`;
}

/** Recently deleted skills, docs and rules, each in one JSON file. */
export class TrashStore {
  private readonly trashDir: string;
  private readonly tmpDir: string;
  private dirMtimeMs: number | null = null;
  private dirty = true;

  constructor(trashDir: string, tmpDir: string) {
    this.trashDir = trashDir;
    this.tmpDir = tmpDir;
  }

  async readMeta(cached: TrashMeta[]): Promise<TrashMeta[]> {
    let dirStat;
    try {
      dirStat = await stat(this.trashDir);
    } catch {
      this.dirMtimeMs = null;
      this.dirty = false;
      return [];
    }
    if (!this.dirty && this.dirMtimeMs === dirStat.mtimeMs) {
      return cached;
    }
    let entries: string[];
    try {
      entries = await readdir(this.trashDir);
    } catch {
      this.dirMtimeMs = null;
      this.dirty = false;
      return [];
    }
    const items: TrashMeta[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const meta = await this.readEntryMeta(entry);
      if (meta) items.push(meta);
    }
    items.sort((a, b) => b.at - a.at);
    this.dirMtimeMs = dirStat.mtimeMs;
    this.dirty = false;
    return items;
  }

  private async readEntryMeta(entry: string): Promise<TrashMeta | null> {
    try {
      const parsed = JSON.parse(
        await readFile(join(this.trashDir, entry), "utf8"),
      ) as Partial<TrashPayload>;
      if (
        parsed &&
        isTrashKind(parsed.kind) &&
        typeof parsed.key === "string" &&
        typeof parsed.name === "string" &&
        typeof parsed.at === "number"
      ) {
        return {
          kind: parsed.kind,
          key: parsed.key,
          name: parsed.name,
          at: parsed.at,
          ...("reason" in parsed && typeof parsed.reason === "string"
            ? { reason: parsed.reason }
            : {}),
          fileName: entry,
        };
      }
    } catch {
      // Ignore corrupt trash entry.
    }
    return null;
  }

  async readPayload(entry: TrashMeta): Promise<TrashPayload | null> {
    try {
      const parsed = JSON.parse(
        await readFile(join(this.trashDir, entry.fileName), "utf8"),
      ) as TrashPayload;
      if (parsed && isTrashKind(parsed.kind) && parsed.key) return parsed;
    } catch {
      // Corrupt or removed trash file.
    }
    return null;
  }

  async write(payload: TrashPayload): Promise<void> {
    await writeJsonAtomic(
      join(this.trashDir, trashFileName(payload.kind, payload.key)),
      this.tmpDir,
      payload,
    );
    this.dirty = true;
  }

  async remove(kind: TrashKind, key: string): Promise<void> {
    await unlink(join(this.trashDir, trashFileName(kind, key))).catch(() => undefined);
    this.dirty = true;
  }
}

export function hasTrashChanged(prev: readonly TrashMeta[], next: readonly TrashMeta[]): boolean {
  if (next.length !== prev.length) return true;
  return next.some(
    (t, i) => t.kind !== prev[i]?.kind || t.key !== prev[i]?.key || t.at !== prev[i]?.at,
  );
}
