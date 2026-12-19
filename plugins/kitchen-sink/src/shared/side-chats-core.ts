export const SIDE_CHATS_TAB_ID = "side-chats";
export const SIDE_CHATS_CHANNEL = "side-chats";

export const SIDE_CHAT_STATUSES = [
  "active",
  "error",
  "idle",
  "pending",
  "starting",
  "stopping",
] as const;

export type SideChatStatus = (typeof SIDE_CHAT_STATUSES)[number];

export interface SideChatSummary {
  id: string;
  parentThreadId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  quotedText: string | null;
  status: SideChatStatus;
  lastMessagePreview: string | null;
}

export interface SideChatSignal {
  parentThreadId: string;
  sideChatThreadId?: string;
  reason: "created" | "updated" | "deleted";
}

export function isSideChatSignal(value: unknown): value is SideChatSignal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.parentThreadId !== "string" || record.parentThreadId.length === 0) return false;
  if (
    record.sideChatThreadId !== undefined &&
    (typeof record.sideChatThreadId !== "string" || record.sideChatThreadId.length === 0)
  ) {
    return false;
  }
  return record.reason === "created" || record.reason === "updated" || record.reason === "deleted";
}

export type SideChatTabTarget =
  | {
      kind: "create";
      question: string;
      quotedText?: string;
    }
  | {
      kind: "compose";
      question?: string;
      quotedText?: string;
    }
  | {
      kind: "select";
      sideChatThreadId: string;
    };

export function isSideChatTabTarget(value: unknown): value is SideChatTabTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "create") {
    return (
      typeof record.question === "string" &&
      record.question.trim().length > 0 &&
      (record.quotedText === undefined || typeof record.quotedText === "string")
    );
  }
  if (record.kind === "compose") {
    return (
      (record.question === undefined || typeof record.question === "string") &&
      (record.quotedText === undefined || typeof record.quotedText === "string")
    );
  }
  if (record.kind === "select") {
    return typeof record.sideChatThreadId === "string" && record.sideChatThreadId.length > 0;
  }
  return false;
}

const SLASH_COMMAND_RE = /^\s*\/(side|btw)(?:(?:\s+([\s\S]*))|\s*)$/i;
const SLASH_PREFIX_RE = /^(\s*)(\/(?:side|btw))(?=\s|$)/i;

export interface ParsedSideChatCommand {
  readonly command: "side" | "btw";
  readonly question: string;
}

/** Parse a leading `/side` or `/btw` composer command; returns null for ordinary text. */
export function parseSideChatSlashCommand(text: string): ParsedSideChatCommand | null {
  const match = SLASH_COMMAND_RE.exec(text);
  if (!match) return null;
  const command = match[1]?.toLowerCase() === "btw" ? "btw" : "side";
  const question = (match[2] ?? "").trim();
  return { command, question };
}

/** Character range of a leading `/side` or `/btw` token for composer rich-text highlighting. */
export function matchSideChatSlashPrefix(text: string): readonly { from: number; to: number }[] {
  const match = SLASH_PREFIX_RE.exec(text);
  if (!match) return [];
  const leading = match[1]?.length ?? 0;
  const token = match[2] ?? "";
  return [{ from: leading, to: leading + token.length }];
}
