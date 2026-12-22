import {
  experimental_PluginRpcRefusal as PluginRpcRefusal,
  type BbPluginApi,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk";
import { instructionFiles } from "@bb-plugins/instructions";
import type Database from "better-sqlite3";
import {
  SIDE_CHATS_CHANNEL,
  type SideChatCreateInput,
  type SideChatDefaults,
  type SideChatExecution,
  type SideChatStatus,
  type SideChatSummary,
} from "../../shared/side-chats.ts";

type ThreadResponse = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type ThreadListItem = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type TimelineRow = Extract<
  Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["timeline"]>>,
  { rows: readonly unknown[] }
>["rows"][number];

type PromptInput = NewThreadRequest["input"][number];
type TextInput = Extract<PromptInput, { type: "text" }>;
type TextMention = NonNullable<TextInput["mentions"]>[number];

const instructions = instructionFiles(import.meta.url);

const MAX_TRANSCRIPT_MESSAGES = 8;
const MAX_SINGLE_MESSAGE_CHARS = 1200;
const MAX_TOTAL_TRANSCRIPT_CHARS = 6000;
const MAX_TITLE_CHARS = 72;
const MAX_PREVIEW_CHARS = 180;
const MAX_PROMOTE_CHARS = 4000;
const MAX_QUOTED_CHARS = 4000;
const SDK_READ_TIMEOUT_MS = 10_000;

export interface SideChatRow {
  side_chat_thread_id: string;
  parent_thread_id: string;
  title: string;
  quoted_text: string | null;
  status: string;
  last_message_preview: string | null;
  created_at: number;
  updated_at: number;
}

const VALID_STATUSES = new Set<SideChatStatus>([
  "active",
  "error",
  "idle",
  "pending",
  "starting",
  "stopping",
]);

function normalizeStatus(status: string | undefined | null): SideChatStatus {
  if (status && VALID_STATUSES.has(status as SideChatStatus)) {
    return status as SideChatStatus;
  }
  return "idle";
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
  if (candidate.status === 404) return true;
  if (candidate.code === "thread_not_found" || candidate.code === "not_found") return true;
  return typeof candidate.message === "string" && /not\s+found/i.test(candidate.message);
}

/**
 * Create the `side_chats` table idempotently without modifying the shared
 * `storageMigrations` array index, keeping parallel feature branches merge-safe.
 */
export function ensureSideChatsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS side_chats (
      side_chat_thread_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      quoted_text TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      last_message_preview TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_side_chats_parent_updated
      ON side_chats (parent_thread_id, updated_at DESC, created_at DESC);
  `);
}

function dbFor(bb: BbPluginApi): Database.Database {
  const db = bb.storage.database();
  ensureSideChatsTable(db);
  return db;
}

function rowToSummary(row: SideChatRow): SideChatSummary {
  return {
    id: row.side_chat_thread_id,
    parentThreadId: row.parent_thread_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    quotedText: row.quoted_text,
    status: normalizeStatus(row.status),
    lastMessagePreview: row.last_message_preview,
  };
}

export function listSideChatRows(db: Database.Database, parentThreadId: string): SideChatRow[] {
  ensureSideChatsTable(db);
  return db
    .prepare(
      `SELECT side_chat_thread_id, parent_thread_id, title, quoted_text, status,
              last_message_preview, created_at, updated_at
       FROM side_chats
       WHERE parent_thread_id = ?
       ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(parentThreadId) as SideChatRow[];
}

export function getSideChatRow(
  db: Database.Database,
  sideChatThreadId: string,
): SideChatRow | null {
  ensureSideChatsTable(db);
  const row = db
    .prepare(
      `SELECT side_chat_thread_id, parent_thread_id, title, quoted_text, status,
              last_message_preview, created_at, updated_at
       FROM side_chats
       WHERE side_chat_thread_id = ?`,
    )
    .get(sideChatThreadId) as SideChatRow | undefined;
  return row ?? null;
}

export function insertSideChatRow(db: Database.Database, row: SideChatRow): void {
  ensureSideChatsTable(db);
  db.prepare(
    `INSERT OR REPLACE INTO side_chats (
       side_chat_thread_id, parent_thread_id, title, quoted_text, status,
       last_message_preview, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.side_chat_thread_id,
    row.parent_thread_id,
    row.title,
    row.quoted_text,
    row.status,
    row.last_message_preview,
    row.created_at,
    row.updated_at,
  );
}

export function updateSideChatRow(
  db: Database.Database,
  sideChatThreadId: string,
  patch: {
    status?: SideChatStatus;
    lastMessagePreview?: string | null;
    updatedAt?: number;
  },
): void {
  ensureSideChatsTable(db);
  const existing = getSideChatRow(db, sideChatThreadId);
  if (!existing) return;
  db.prepare(
    `UPDATE side_chats
     SET status = ?, last_message_preview = ?, updated_at = ?
     WHERE side_chat_thread_id = ?`,
  ).run(
    patch.status ?? existing.status,
    patch.lastMessagePreview !== undefined
      ? patch.lastMessagePreview
      : existing.last_message_preview,
    patch.updatedAt ?? existing.updated_at,
    sideChatThreadId,
  );
}

export function deleteSideChatRow(db: Database.Database, sideChatThreadId: string): boolean {
  ensureSideChatsTable(db);
  const info = db
    .prepare(`DELETE FROM side_chats WHERE side_chat_thread_id = ?`)
    .run(sideChatThreadId);
  return info.changes > 0;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function deriveSideChatTitle(question: string): string {
  const firstLine =
    question
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? question;
  const cleaned = collapseWhitespace(firstLine);
  return truncateText(cleaned || "Side chat", MAX_TITLE_CHARS);
}

export function formatPreview(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = collapseWhitespace(text);
  if (!cleaned) return null;
  return truncateText(cleaned, MAX_PREVIEW_CHARS);
}

/**
 * Cap side-chat permissions so an ephemeral side question prefers a sandboxed
 * mode (`auto` or `accept-edits`) supported by the provider and never widens
 * permissions above the parent thread.
 */
export function capSideChatPermissionMode(
  parentMode: "accept-edits" | "auto" | "full" | undefined,
  supportedModes?: readonly ("accept-edits" | "auto" | "full")[],
): "accept-edits" | "auto" | "full" {
  const preferred: readonly ("accept-edits" | "auto" | "full")[] =
    parentMode === "accept-edits"
      ? ["accept-edits", "auto", "full"]
      : ["auto", "accept-edits", "full"];
  if (!supportedModes || supportedModes.length === 0) {
    return preferred[0]!;
  }
  const allowed = new Set(supportedModes);
  const picked = preferred.find((mode) => allowed.has(mode));
  if (picked) return picked;
  if (parentMode && allowed.has(parentMode)) return parentMode;
  return supportedModes[0]!;
}

function formatBlockquote(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

interface ConversationMessage {
  role: "user" | "assistant";
  text: string;
}

function collectConversationMessages(rows: readonly TimelineRow[]): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const row of rows) {
    if (row.kind === "conversation") {
      const text = typeof row.text === "string" ? row.text.trim() : "";
      if (!text) continue;
      if (row.role === "user" || row.role === "assistant") {
        messages.push({ role: row.role, text });
      }
      continue;
    }
    if (row.kind === "turn" && Array.isArray(row.children)) {
      messages.push(...collectConversationMessages(row.children));
    }
  }
  return messages;
}

export function buildBoundedTranscript(rows: readonly TimelineRow[]): string {
  const recent = collectConversationMessages(rows).slice(-MAX_TRANSCRIPT_MESSAGES);
  if (recent.length === 0) return "(No prior messages in the parent thread yet.)";
  const blocks: string[] = [];
  let total = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const entry = recent[index]!;
    const label = entry.role === "user" ? "User" : "Assistant";
    const body = truncateText(entry.text, MAX_SINGLE_MESSAGE_CHARS);
    const formatted = `${label}: ${body}`;
    if (blocks.length > 0 && total + formatted.length + 2 > MAX_TOTAL_TRANSCRIPT_CHARS) {
      break;
    }
    blocks.push(formatted);
    total += formatted.length + 2;
  }
  blocks.reverse();
  return blocks.join("\n\n");
}

export function buildParentContextHandoff(args: {
  parentThread: Pick<ThreadResponse, "id" | "title" | "titleFallback">;
  rows: readonly TimelineRow[];
  quotedText?: string;
}): string {
  const parentTitle =
    args.parentThread.title?.trim() ||
    args.parentThread.titleFallback?.trim() ||
    args.parentThread.id;
  const transcript = buildBoundedTranscript(args.rows);
  const trimmedQuote = args.quotedText ? truncateText(args.quotedText, MAX_QUOTED_CHARS) : "";
  const quotedSection = trimmedQuote
    ? `\n\nPassage highlighted by the user from the parent thread:\n${formatBlockquote(trimmedQuote)}`
    : "";
  return instructions.read("side-chat-handoff", {
    parentTitle,
    parentThreadId: args.parentThread.id,
    transcript,
    quotedSection,
  });
}

export function formatPromotedSummary(title: string, answer: string): string {
  const cleanTitle = collapseWhitespace(title) || "Side chat";
  const cleanAnswer = truncateText(answer, MAX_PROMOTE_CHARS);
  return `From side chat ("${cleanTitle}"):\n${cleanAnswer}`;
}

function publishChange(
  bb: BbPluginApi,
  parentThreadId: string,
  reason: "created" | "updated" | "deleted",
  sideChatThreadId?: string,
): void {
  bb.realtime.publish(SIDE_CHATS_CHANNEL, {
    parentThreadId,
    ...(sideChatThreadId ? { sideChatThreadId } : {}),
    reason,
  });
}

function combineSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SDK_READ_TIMEOUT_MS);
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

export async function listSideChats(
  bb: BbPluginApi,
  parentThreadId: string,
  callerSignal?: AbortSignal,
): Promise<SideChatSummary[]> {
  const db = dbFor(bb);
  const rows = listSideChatRows(db, parentThreadId);
  if (rows.length === 0) return [];

  const ids = rows.map((row) => row.side_chat_thread_id);
  const signal = combineSignal(callerSignal);
  let liveById: Map<string, ThreadListItem> | null = null;
  try {
    const listed = await bb.sdk.threads.list({
      threadIds: ids,
      includeHidden: true,
      limit: Math.min(200, ids.length),
      signal,
    });
    if (Array.isArray(listed)) {
      liveById = new Map(listed.map((thread) => [thread.id, thread]));
    }
  } catch {
    // Keep cached SQLite rows usable if the server query transiently fails.
    liveById = null;
  }

  const summaries: SideChatSummary[] = [];
  for (const row of rows) {
    if (liveById) {
      const live = liveById.get(row.side_chat_thread_id);
      if (!live || live.deletedAt !== null || live.archivedAt !== null) {
        deleteSideChatRow(db, row.side_chat_thread_id);
        continue;
      }
      const nextStatus = normalizeStatus(live.status);
      const nextUpdated = Math.max(row.updated_at, live.updatedAt ?? row.updated_at);
      if (nextStatus !== row.status || nextUpdated !== row.updated_at) {
        updateSideChatRow(db, row.side_chat_thread_id, {
          status: nextStatus,
          updatedAt: nextUpdated,
        });
      }
      summaries.push({
        id: row.side_chat_thread_id,
        parentThreadId: row.parent_thread_id,
        title: row.title,
        createdAt: row.created_at,
        updatedAt: nextUpdated,
        quotedText: row.quoted_text,
        status: nextStatus,
        lastMessagePreview: row.last_message_preview,
      });
      continue;
    }
    summaries.push(rowToSummary(row));
  }
  return summaries;
}

async function getParentThread(
  bb: BbPluginApi,
  parentThreadId: string,
  signal: AbortSignal,
): Promise<ThreadResponse> {
  let parent: ThreadResponse;
  try {
    parent = await bb.sdk.threads.get({ threadId: parentThreadId, signal });
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new PluginRpcRefusal({
        code: "not_found",
        message: "Parent thread was not found.",
      });
    }
    throw error;
  }
  if (parent.deletedAt !== null) {
    throw new PluginRpcRefusal({
      code: "invalid",
      message: "Cannot start a side chat on a deleted thread.",
    });
  }
  return parent;
}

/** The parent's own model and effort, with permissions capped by {@link capSideChatPermissionMode}. */
async function executionDefaults(
  bb: BbPluginApi,
  parent: ThreadResponse,
  signal: AbortSignal,
): Promise<SideChatExecution> {
  const [defaults, providers] = await Promise.all([
    Promise.resolve()
      .then(() => bb.sdk.threads.defaultExecutionOptions({ threadId: parent.id, signal }))
      .catch(() => null),
    Promise.resolve()
      .then(() => bb.sdk.providers.list({ signal }))
      .catch(() => null),
  ]);
  const supportedModes = providers?.find((provider) => provider.id === parent.providerId)
    ?.capabilities?.permissionModes;
  return {
    providerId: parent.providerId,
    ...(defaults?.model ? { model: defaults.model } : {}),
    ...(defaults?.reasoningLevel ? { reasoningLevel: defaults.reasoningLevel } : {}),
    ...(defaults?.serviceTier ? { serviceTier: defaults.serviceTier } : {}),
    permissionMode: capSideChatPermissionMode(defaults?.permissionMode, supportedModes),
  };
}

export async function readSideChatDefaults(
  bb: BbPluginApi,
  parentThreadId: string,
  callerSignal?: AbortSignal,
): Promise<SideChatDefaults> {
  const signal = combineSignal(callerSignal);
  const parent = await getParentThread(bb, parentThreadId, signal);
  const [execution, project] = await Promise.all([
    executionDefaults(bb, parent, signal),
    Promise.resolve()
      .then(() => bb.sdk.projects.get({ projectId: parent.projectId, signal }))
      .catch(() => null),
  ]);
  return {
    ...execution,
    projectId: parent.projectId,
    projectName: project?.kind === "standard" ? project.name : null,
    environmentId: parent.environmentId,
  };
}

function isVisibleText(part: PromptInput): part is TextInput {
  return part.type === "text" && part.visibility !== "agent-only";
}

function moveMention(mention: TextMention, by: number): TextMention {
  return { ...mention, start: mention.start + by, end: mention.end + by };
}

/** Puts the quoted passage above the question, moving the question's mentions along with it. */
function withQuote(input: readonly PromptInput[], quotedText: string | undefined): PromptInput[] {
  if (!quotedText) return [...input];
  const quote = `${formatBlockquote(quotedText)}\n\n`;
  const at = input.findIndex(isVisibleText);
  const text = input[at];
  if (!text || text.type !== "text") return [{ type: "text", text: quote, mentions: [] }, ...input];
  const moved: TextInput = {
    ...text,
    text: quote + text.text,
    mentions: (text.mentions ?? []).map((mention) => moveMention(mention, quote.length)),
  };
  return input.map((part, index) => (index === at ? moved : part));
}

/** Whether the prompt opens with one of the agent's own commands, which must stay its first text. */
function opensWithCommand(input: readonly PromptInput[]): boolean {
  const first = input[0];
  return (
    first?.type === "text" &&
    (first.mentions ?? []).some(
      ({ start, resource }) =>
        resource.kind === "command" &&
        resource.source === "command" &&
        first.text.slice(0, start).trim() === "",
    )
  );
}

/** The parent's context goes first, except before a command, which only works at the start. */
function firstTurnInput(
  question: readonly PromptInput[],
  handoff: string,
  quotedText: string | undefined,
): PromptInput[] {
  const context: PromptInput = {
    type: "text",
    text: handoff,
    mentions: [],
    visibility: "agent-only",
  };
  return opensWithCommand(question)
    ? [...question, context]
    : [context, ...withQuote(question, quotedText)];
}

/** The text a side chat is named after: its question, else its first attachment. */
function questionText(input: readonly PromptInput[]): string {
  const text = input
    .filter(isVisibleText)
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (text) return text;
  const file = input.find((part) => part.type === "localFile" || part.type === "localImage");
  if (!file) return "";
  const name = file.type === "localFile" ? file.name : undefined;
  return name ?? file.path.split("/").at(-1) ?? "";
}

export async function createSideChat(
  bb: BbPluginApi,
  input: SideChatCreateInput,
  callerSignal?: AbortSignal,
): Promise<SideChatSummary> {
  const signal = combineSignal(callerSignal);
  const parent = await getParentThread(bb, input.parentThreadId, signal);
  const { input: question, ...picks } = input.request;
  const [inherited, timeline] = await Promise.all([
    picks.providerId === undefined ? executionDefaults(bb, parent, signal) : null,
    Promise.resolve()
      .then(() =>
        bb.sdk.threads.timeline({ threadId: parent.id, includeNestedRows: "false", signal }),
      )
      .catch(() => null),
  ]);

  const trimmedQuoted = input.quotedText?.trim()
    ? truncateText(input.quotedText, MAX_QUOTED_CHARS)
    : undefined;
  const askedText = questionText(question);
  const title = deriveSideChatTitle(askedText);
  const handoff = buildParentContextHandoff({
    parentThread: parent,
    rows: timeline?.rows ?? [],
    quotedText: trimmedQuoted,
  });

  const spawned = await bb.sdk.threads.spawn({
    ...inherited,
    ...picks,
    projectId: parent.projectId,
    environment: parent.environmentId
      ? { type: "reuse", environmentId: parent.environmentId }
      : { type: "project-default" },
    parentThreadId: parent.id,
    lifecycleOwnerThreadId: parent.id,
    parentNotifications: "off",
    visibility: "hidden",
    title,
    pluginMetadata: {
      kind: "side-chat",
      parentThreadId: parent.id,
    },
    input: firstTurnInput(question, handoff, trimmedQuoted),
  });

  const now = Date.now();
  const row: SideChatRow = {
    side_chat_thread_id: spawned.id,
    parent_thread_id: parent.id,
    title,
    quoted_text: trimmedQuoted ?? null,
    status: normalizeStatus(spawned.status),
    last_message_preview: formatPreview(askedText),
    created_at: spawned.createdAt ?? now,
    updated_at: spawned.updatedAt ?? now,
  };
  insertSideChatRow(dbFor(bb), row);
  publishChange(bb, parent.id, "created", spawned.id);
  return rowToSummary(row);
}

export async function sendSideChatMessage(
  bb: BbPluginApi,
  input: {
    sideChatThreadId: string;
    message: string;
  },
): Promise<{ sideChatThreadId: string; delivery: string }> {
  const db = dbFor(bb);
  const row = getSideChatRow(db, input.sideChatThreadId);
  if (!row) {
    throw new PluginRpcRefusal({
      code: "not_found",
      message: "Side chat was not found.",
    });
  }
  const result = await bb.sdk.threads.send({
    threadId: input.sideChatThreadId,
    mode: "queue-if-active",
    input: [{ type: "text", text: input.message.trim(), mentions: [] }],
  });
  updateSideChatRow(db, input.sideChatThreadId, {
    status: "active",
    updatedAt: Date.now(),
  });
  publishChange(bb, row.parent_thread_id, "updated", input.sideChatThreadId);
  return {
    sideChatThreadId: input.sideChatThreadId,
    delivery: result.delivery,
  };
}

async function disposeSideChatThread(
  bb: BbPluginApi,
  sideChatThreadId: string,
  mode: "archive" | "delete",
): Promise<void> {
  try {
    if (mode === "delete") {
      await bb.sdk.threads.delete({ threadId: sideChatThreadId, childThreadsConfirmed: true });
    } else {
      await bb.sdk.threads.archive({ threadId: sideChatThreadId });
    }
  } catch (error) {
    if (isNotFoundError(error)) return;
    if (mode === "delete") {
      await Promise.resolve()
        .then(() => bb.sdk.threads.archive({ threadId: sideChatThreadId }))
        .catch(() => {});
    }
  }
}

export async function deleteSideChat(
  bb: BbPluginApi,
  sideChatThreadId: string,
): Promise<{ deleted: boolean; sideChatThreadId: string }> {
  const db = dbFor(bb);
  const row = getSideChatRow(db, sideChatThreadId);
  if (!row) {
    return { deleted: false, sideChatThreadId };
  }
  await disposeSideChatThread(bb, sideChatThreadId, "delete");
  deleteSideChatRow(db, sideChatThreadId);
  publishChange(bb, row.parent_thread_id, "deleted", sideChatThreadId);
  return { deleted: true, sideChatThreadId };
}

async function latestAssistantAnswer(
  bb: BbPluginApi,
  sideChatThreadId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const response = await bb.sdk.threads.output({ threadId: sideChatThreadId, signal });
    if (response?.output && response.output.trim().length > 0) {
      return response.output.trim();
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new PluginRpcRefusal({
        code: "not_found",
        message: "Side chat thread no longer exists.",
      });
    }
  }

  try {
    const timeline = await bb.sdk.threads.timeline({
      threadId: sideChatThreadId,
      includeNestedRows: "false",
      signal,
    });
    const messages = collectConversationMessages(timeline.rows);
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (candidate?.role === "assistant" && candidate.text.trim().length > 0) {
        return candidate.text.trim();
      }
    }
  } catch {
    // Ignore fallback failure; caller checks null.
  }
  return null;
}

export async function promoteSideChatSummary(
  bb: BbPluginApi,
  input: {
    parentThreadId: string;
    sideChatThreadId: string;
  },
  callerSignal?: AbortSignal,
): Promise<{ sideChatThreadId: string; title: string; snippet: string }> {
  const db = dbFor(bb);
  const row = getSideChatRow(db, input.sideChatThreadId);
  if (!row || row.parent_thread_id !== input.parentThreadId) {
    throw new PluginRpcRefusal({
      code: "not_found",
      message: "Side chat does not belong to this thread.",
    });
  }
  const signal = combineSignal(callerSignal);
  const answer = await latestAssistantAnswer(bb, input.sideChatThreadId, signal);
  if (!answer) {
    throw new PluginRpcRefusal({
      code: "conflict",
      message: "This side chat does not have an answer to add yet.",
    });
  }
  const preview = formatPreview(answer);
  if (preview && preview !== row.last_message_preview) {
    updateSideChatRow(db, input.sideChatThreadId, {
      lastMessagePreview: preview,
      updatedAt: Date.now(),
    });
  }
  return {
    sideChatThreadId: input.sideChatThreadId,
    title: row.title,
    snippet: formatPromotedSummary(row.title, answer),
  };
}

export async function cleanupSideChatsForParent(
  bb: BbPluginApi,
  parentThreadId: string,
  mode: "archive" | "delete",
): Promise<number> {
  const db = dbFor(bb);
  const rows = listSideChatRows(db, parentThreadId);
  if (rows.length === 0) return 0;
  await Promise.allSettled(
    rows.map(async (row) => {
      await disposeSideChatThread(bb, row.side_chat_thread_id, mode);
      deleteSideChatRow(db, row.side_chat_thread_id);
    }),
  );
  publishChange(bb, parentThreadId, "deleted");
  return rows.length;
}

export function registerSideChatLifecycle(bb: BbPluginApi): void {
  ensureSideChatsTable(bb.storage.database());

  bb.events.on("thread.active", ({ thread }) => {
    const db = dbFor(bb);
    const row = getSideChatRow(db, thread.id);
    if (!row) return;
    updateSideChatRow(db, thread.id, { status: "active", updatedAt: Date.now() });
    publishChange(bb, row.parent_thread_id, "updated", thread.id);
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    const db = dbFor(bb);
    const row = getSideChatRow(db, thread.id);
    if (!row) return;
    const preview = formatPreview(lastAssistantText);
    updateSideChatRow(db, thread.id, {
      status: "idle",
      ...(preview ? { lastMessagePreview: preview } : {}),
      updatedAt: Date.now(),
    });
    publishChange(bb, row.parent_thread_id, "updated", thread.id);
  });

  bb.events.on("thread.failed", ({ thread }) => {
    const db = dbFor(bb);
    const row = getSideChatRow(db, thread.id);
    if (!row) return;
    updateSideChatRow(db, thread.id, { status: "error", updatedAt: Date.now() });
    publishChange(bb, row.parent_thread_id, "updated", thread.id);
  });

  bb.events.on("thread.archived", async ({ thread }) => {
    const db = dbFor(bb);
    const trackedSelf = getSideChatRow(db, thread.id);
    if (trackedSelf) {
      deleteSideChatRow(db, thread.id);
      publishChange(bb, trackedSelf.parent_thread_id, "deleted", thread.id);
    }
    await cleanupSideChatsForParent(bb, thread.id, "archive");
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    const db = dbFor(bb);
    const trackedSelf = getSideChatRow(db, thread.id);
    if (trackedSelf) {
      deleteSideChatRow(db, thread.id);
      publishChange(bb, trackedSelf.parent_thread_id, "deleted", thread.id);
    }
    await cleanupSideChatsForParent(bb, thread.id, "delete");
  });

  bb.experimental_hooks.on("thread.delete_finalize", async ({ threadId }) => {
    try {
      const db = dbFor(bb);
      const trackedSelf = getSideChatRow(db, threadId);
      if (trackedSelf) {
        deleteSideChatRow(db, threadId);
        publishChange(bb, trackedSelf.parent_thread_id, "deleted", threadId);
      }
      await cleanupSideChatsForParent(bb, threadId, "delete");
    } catch {
      // Never block parent thread deletion if best-effort side-chat cleanup fails.
    }
    return { action: "proceed" };
  });
}
