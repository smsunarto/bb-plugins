import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ISO_DATE_PATTERN, PROJECT_PREFIX_PATTERN } from "../shared/contract.js";

export type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
export type SqlParameter = string | number;

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type TasksStoreErrorCode =
  | "task_parent_invalid"
  | "subtask_depth_exceeded"
  | "subtask_project_mismatch"
  | "label_project_mismatch"
  | "project_not_empty"
  | "project_prefix_conflict";

/** A refused store operation carrying a domain error code callers map onto their error surface. */
export class TasksStoreError extends Error {
  constructor(
    readonly code: TasksStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TasksStoreError";
  }
}

let lastUlidMs = -1;
let lastUlidRandom = 0n;

export function createUlid(now = Date.now()): string {
  let random: bigint;
  if (now === lastUlidMs) {
    random = lastUlidRandom + 1n;
  } else {
    random = 0n;
    for (const byte of randomBytes(10)) random = (random << 8n) | BigInt(byte);
  }
  lastUlidMs = now;
  lastUlidRandom = random;
  let value = (BigInt(now) << 80n) | random;

  let id = "";
  for (let index = 0; index < 26; index += 1) {
    id = ULID_ALPHABET[Number(value & 31n)] + id;
    value >>= 5n;
  }
  return id;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function addInClause(
  clauses: string[],
  parameters: Record<string, SqlParameter>,
  prefix: string,
  values: readonly SqlParameter[] | undefined,
  buildClause: (placeholders: string) => string,
): void {
  if (values === undefined) return;
  if (values.length === 0) {
    clauses.push("0 = 1");
    return;
  }
  const names = values.map((value, index) => {
    const name = `${prefix}${index}`;
    parameters[name] = value;
    return `@${name}`;
  });
  clauses.push(buildClause(names.join(", ")));
}

export function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} must not be empty`);
  return trimmed;
}

export function validatePrefix(prefix: string): string {
  if (!PROJECT_PREFIX_PATTERN.test(prefix)) {
    throw new Error(
      "Project prefix must be uppercase alphanumeric, start with a letter, and contain at most 10 characters",
    );
  }
  return prefix;
}

export function validateDueDate(dueDate: string | null): string | null {
  if (dueDate === null) return null;
  if (!ISO_DATE_PATTERN.test(dueDate)) {
    throw new Error("dueDate must be a valid calendar date in YYYY-MM-DD format");
  }
  const parsed = new Date(`${dueDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== dueDate) {
    throw new Error("dueDate must be a valid calendar date in YYYY-MM-DD format");
  }
  return dueDate;
}

export function validateLinkedBbProjectId(id: string | null): string | null {
  if (id !== null && !id.startsWith("proj_")) {
    throw new Error("linkedBbProjectId must be a bb proj_* id");
  }
  return id;
}

export function validateThreadId(id: string): string;
export function validateThreadId(id: null): null;
export function validateThreadId(id: string | null): string | null;
export function validateThreadId(id: string | null): string | null {
  if (id !== null && !id.startsWith("thr_")) {
    throw new Error("threadId must be a bb thr_* id");
  }
  return id;
}

export function validateBlobPath(blobPath: string): string {
  const path = requireNonEmpty(blobPath, "Attachment blobPath");
  const segments = path.split(/[\\/]/);
  if (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    segments.includes("..")
  ) {
    throw new Error("Attachment blobPath must be relative to the plugin data directory");
  }
  return path;
}
