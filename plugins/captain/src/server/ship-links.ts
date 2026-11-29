/**
 * Resolves the two ship-ask banner links without blocking or reimplementing
 * Source Control or Tasks:
 *
 * 1. Source Control version-control page link (`/plugins/source-control/...`),
 *    reusing `source-control`'s own RPCs (`legacyChange`, `changeForThread`,
 *    `refreshThread`, `changeDetail`), falling back to GitHub PR/compare URLs
 *    when Source Control is unavailable or has no matching change.
 * 2. Jump-to-review link: explicit `ask.messageSeq` override (`bb captain ask link`),
 *    else the first Captain assistant message at or after `ask.askedAt` that names
 *    the ask id or task key, else the crew's `Final:` report comment (with its
 *    attachments) on the task, else null.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  githubCompareUrl,
  sourceControlReviewUrl,
  taskDetailUrl,
  type ShipLinks,
  type ShipReportAttachment,
  type ShipReviewLink,
  type ShipSourceControlLink,
  type ShipSummary,
} from "../contract/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { crewOnTask, readCrew } from "./crew.ts";
import type { Ask } from "./store.ts";
import type { TrackerComment } from "./tracker.ts";

const SOURCE_CONTROL_PLUGIN_ID = "source-control";
/** Bounded deadline for optional cross-plugin Source Control RPC lookups. */
const SOURCE_CONTROL_DEADLINE_MS = 3_000;
/** Max backward event pages read when searching for the Captain's presenting message. */
const MAX_EVENT_PAGES = 5;
const EVENT_PAGE_LIMIT = "100";
/** Cap crew Final report body sent to the banner dialog. */
const MAX_REPORT_BODY_CHARS = 20_000;

const legacyChangeOutputSchema = z.record(
  z.string(),
  z.object({
    key: z.string().nullable(),
    problem: z.string().nullable().optional(),
  }),
);

const changeForThreadOutputSchema = z.record(
  z.string(),
  z.object({
    state: z.string(),
    key: z.string().nullable().optional(),
  }),
);

const changeDetailOutputSchema = z.record(
  z.string(),
  z.object({
    state: z.string(),
  }),
);

const refreshThreadOutputSchema = z.object({ ok: z.literal(true) });

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function boundedMatch(text: string, token: string): boolean {
  if (token.trim() === "") return false;
  const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, "iu");
  return re.test(text);
}

/**
 * Whether a Captain assistant message presents `ask`: names either its ask id
 * (e.g. `a7`) or its task key (e.g. `BBP-185`) as a bounded token.
 */
export function matchesAskMessage(
  text: string,
  target: { askId: string; taskKey: string | null },
): boolean {
  if (target.taskKey !== null && boundedMatch(text, target.taskKey)) return true;
  return boundedMatch(text, target.askId);
}

/** Deterministic GitHub ChangeKey for a non-fork repository branch (`gh:owner/repo:owner:branch`). */
export function directGithubChangeKey(repo: string | null, branch: string | null): string | null {
  if (repo === null || branch === null || branch.trim() === "") return null;
  const [owner, name, extra] = repo.split("/");
  if (!owner || !name || extra !== undefined) return null;
  const lowerOwner = owner.toLowerCase();
  const lowerRepo = `${lowerOwner}/${name.toLowerCase()}`;
  return `gh:${lowerRepo}:${lowerOwner}:${branch}`;
}

function taskAttachmentDownloadUrl(attachmentId: string): string {
  return `/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=${encodeURIComponent(attachmentId)}`;
}

/**
 * Picks the crew's `Final:` report comment on a task for the fallback when no
 * Captain presenting message exists: ignores Captain comments, prefers the
 * latest `Final:` comment with attachments (matching `head`'s 7-char prefix
 * first), and otherwise takes the latest crew `Final:` comment.
 */
export function pickCrewFinalReport(
  comments: readonly TrackerComment[],
  captainId: string,
  head: string | null,
): TrackerComment | null {
  const finals = comments.filter(
    (comment) => comment.threadId !== captainId && /^Final:/iu.test(comment.body.trimStart()),
  );
  if (finals.length === 0) return null;
  const shortHead = head !== null && head.length >= 7 ? head.slice(0, 7).toLowerCase() : null;
  const withAttachments = finals.filter((comment) => (comment.attachments?.length ?? 0) > 0);
  if (withAttachments.length > 0) {
    if (shortHead !== null) {
      const matchingHead = withAttachments.filter((comment) =>
        comment.body.toLowerCase().includes(shortHead),
      );
      if (matchingHead.length > 0) return matchingHead.at(-1) ?? null;
    }
    return withAttachments.at(-1) ?? null;
  }
  if (shortHead !== null) {
    const matchingHead = finals.filter((comment) => comment.body.toLowerCase().includes(shortHead));
    if (matchingHead.length > 0) return matchingHead.at(-1) ?? null;
  }
  return finals.at(-1) ?? null;
}

// ── Cross-plugin Source Control RPC helper ─────────────────────────────

type ScLookupResult<T> = { ok: true; value: T } | { ok: false };

async function callSourceControl<T>(
  bb: Pick<BbPluginApi, "sdk">,
  method: string,
  input: unknown,
  outputSchema: z.ZodType<T>,
  outer?: AbortSignal,
): Promise<ScLookupResult<T>> {
  const deadline = AbortSignal.timeout(SOURCE_CONTROL_DEADLINE_MS);
  const signal = outer === undefined ? deadline : AbortSignal.any([deadline, outer]);
  try {
    const value = await bb.sdk.plugins.callRpc({
      pluginId: SOURCE_CONTROL_PLUGIN_ID,
      method,
      input: input as never,
      outputSchema,
      signal,
    });
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

async function lookupPrChangeKey(
  bb: Pick<BbPluginApi, "sdk">,
  repo: string,
  prNumber: number,
  threadId: string | undefined,
  signal?: AbortSignal,
): Promise<ScLookupResult<string | null>> {
  const lookup = `pr:${repo.toLowerCase()}#${prNumber}`;
  const res = await callSourceControl(
    bb,
    "legacyChange",
    threadId === undefined ? { keys: [lookup] } : { keys: [lookup], threadId },
    legacyChangeOutputSchema,
    signal,
  );
  if (!res.ok) return { ok: false };
  return { ok: true, value: res.value[lookup]?.key ?? null };
}

async function lookupThreadChangeKey(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  signal?: AbortSignal,
): Promise<ScLookupResult<string | null>> {
  const read = await callSourceControl(
    bb,
    "changeForThread",
    { keys: [threadId] },
    changeForThreadOutputSchema,
    signal,
  );
  if (!read.ok) return { ok: false };
  const row = read.value[threadId];
  if (row?.state === "checkout" && typeof row.key === "string" && row.key.length > 0) {
    return { ok: true, value: row.key };
  }
  if (row?.state === "pending") {
    const refreshed = await callSourceControl(
      bb,
      "refreshThread",
      { threadId },
      refreshThreadOutputSchema,
      signal,
    );
    if (!refreshed.ok) return { ok: false };
    const second = await callSourceControl(
      bb,
      "changeForThread",
      { keys: [threadId] },
      changeForThreadOutputSchema,
      signal,
    );
    if (!second.ok) return { ok: false };
    const secondRow = second.value[threadId];
    if (
      secondRow?.state === "checkout" &&
      typeof secondRow.key === "string" &&
      secondRow.key.length > 0
    ) {
      return { ok: true, value: secondRow.key };
    }
  }
  return { ok: true, value: null };
}

async function readChangeDetailState(
  bb: Pick<BbPluginApi, "sdk">,
  key: string,
  signal?: AbortSignal,
): Promise<ScLookupResult<string | null>> {
  const res = await callSourceControl(
    bb,
    "changeDetail",
    { keys: [key] },
    changeDetailOutputSchema,
    signal,
  );
  if (!res.ok) return { ok: false };
  return { ok: true, value: res.value[key]?.state ?? null };
}

/**
 * Best-effort capture of the Source Control `ChangeKey` when `verdict --ship`
 * opens a ship ask. Never throws or blocks snapshot capture if Source Control
 * is disabled or slow.
 */
export async function captureSourceControlKey(
  bb: Pick<BbPluginApi, "sdk">,
  input: {
    path: "pr" | "direct";
    repo: string;
    prNumber: number | null;
    crewBranch: string | null;
    implementThreadId: string | null;
  },
  signal?: AbortSignal,
): Promise<string | null> {
  if (input.path === "pr" && input.prNumber !== null) {
    const pr = await lookupPrChangeKey(
      bb,
      input.repo,
      input.prNumber,
      input.implementThreadId ?? undefined,
      signal,
    );
    if (pr.ok && pr.value !== null) return pr.value;
    if (input.implementThreadId !== null) {
      const fromThread = await lookupThreadChangeKey(bb, input.implementThreadId, signal);
      if (fromThread.ok && fromThread.value !== null) return fromThread.value;
    }
    return null;
  }
  if (input.implementThreadId !== null) {
    const fromThread = await lookupThreadChangeKey(bb, input.implementThreadId, signal);
    if (fromThread.ok && fromThread.value !== null) return fromThread.value;
  }
  const derived = directGithubChangeKey(input.repo, input.crewBranch);
  if (derived !== null) {
    const detail = await readChangeDetailState(bb, derived, signal);
    if (detail.ok && detail.value === "change") return derived;
  }
  return null;
}

function externalFallback(summary: ShipSummary): ShipSourceControlLink | null {
  if (summary.path !== "direct" && summary.pr !== null) {
    return { kind: "external", href: summary.pr.url, label: `PR #${summary.pr.number}` };
  }
  if (summary.repo !== null) {
    const label = summary.crewBranch ?? summary.head.slice(0, 7);
    return {
      kind: "external",
      href: githubCompareUrl(summary.repo, summary.targetBranch, summary.head),
      label,
    };
  }
  return null;
}

function makeChangeLink(key: string, label: string): ShipSourceControlLink {
  return { kind: "change", key, href: sourceControlReviewUrl(key), label };
}

async function resolveDirectChangeKey(
  bb: Pick<BbPluginApi, "sdk">,
  summary: ShipSummary,
  implementThreadId: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  if (implementThreadId !== null) {
    const fromThread = await lookupThreadChangeKey(bb, implementThreadId, signal);
    if (!fromThread.ok) return null;
    if (fromThread.value !== null) return fromThread.value;
  }
  const derived = directGithubChangeKey(summary.repo, summary.crewBranch);
  if (derived === null) return null;
  const detail = await readChangeDetailState(bb, derived, signal);
  return detail.ok && detail.value === "change" ? derived : null;
}

/**
 * Resolves the Source Control card/link destination for a ship ask:
 * - PR path: Source Control review page for the PR's ChangeKey, else GitHub PR URL.
 * - Direct path: Source Control review page for the crew branch's ChangeKey
 *   (only when Source Control is running and knows the checkout/branch),
 *   else GitHub compare URL pinned to `targetBranch...head`.
 */
export async function resolveSourceControlLink(
  bb: Pick<BbPluginApi, "sdk">,
  summary: ShipSummary,
  getImplementThreadId: () => Promise<string | null>,
  signal?: AbortSignal,
): Promise<ShipSourceControlLink | null> {
  const isPr = summary.path !== "direct" && summary.pr !== null;
  const label = isPr
    ? `PR #${summary.pr!.number}`
    : (summary.crewBranch ?? summary.head.slice(0, 7));

  const storedKey = summary.sourceControlKey ?? null;
  if (storedKey !== null) {
    const detail = await readChangeDetailState(bb, storedKey, signal);
    if (!detail.ok) return externalFallback(summary);
    if (isPr || (detail.value !== null && detail.value !== "missing")) {
      return makeChangeLink(storedKey, label);
    }
  }

  const implementThreadId = await getImplementThreadId();
  if (isPr && summary.repo !== null) {
    const found = await lookupPrChangeKey(
      bb,
      summary.repo,
      summary.pr!.number,
      implementThreadId ?? undefined,
      signal,
    );
    return found.ok && found.value !== null
      ? makeChangeLink(found.value, label)
      : externalFallback(summary);
  }

  const directKey = await resolveDirectChangeKey(bb, summary, implementThreadId, signal);
  return directKey !== null ? makeChangeLink(directKey, label) : externalFallback(summary);
}

// ── Review message & crew Final report resolution ──────────────────────

type AgentMessageEvent = {
  seq: number;
  createdAt: number;
  text: string;
};

function extractAgentMessage(event: {
  type?: unknown;
  seq?: unknown;
  createdAt?: unknown;
  data?: unknown;
}): AgentMessageEvent | null {
  if (event.type !== "item/completed") return null;
  if (typeof event.seq !== "number" || !Number.isInteger(event.seq) || event.seq < 0) return null;
  if (typeof event.createdAt !== "number") return null;
  const data = event.data as { item?: { type?: unknown; text?: unknown } } | undefined;
  if (data?.item?.type !== "agentMessage") return null;
  if (typeof data.item.text !== "string" || data.item.text.trim() === "") return null;
  return { seq: event.seq, createdAt: event.createdAt, text: data.item.text };
}

type RawThreadEvent = {
  type?: unknown;
  seq?: unknown;
  createdAt?: unknown;
  data?: unknown;
};

function scanEventPage(
  rows: readonly RawThreadEvent[],
  askedAt: number,
  candidates: AgentMessageEvent[],
): { reachedBeforeAsk: boolean; lowestSeq: number | null } {
  let reachedBeforeAsk = false;
  let lowestSeq: number | null = null;
  for (const row of rows) {
    if (typeof row.seq === "number") {
      lowestSeq = lowestSeq === null ? row.seq : Math.min(lowestSeq, row.seq);
    }
    if (typeof row.createdAt === "number" && row.createdAt < askedAt) {
      reachedBeforeAsk = true;
      continue;
    }
    const message = extractAgentMessage(row);
    if (message !== null && message.createdAt >= askedAt) {
      candidates.push(message);
    }
  }
  return { reachedBeforeAsk, lowestSeq };
}

/**
 * Scans the Captain thread's `item/completed` events backward from newest until
 * `ask.askedAt` (bounded to `MAX_EVENT_PAGES`), then returns the earliest
 * Captain assistant message at or after `ask.askedAt` that names `ask.id` or
 * `ask.taskKey`.
 */
async function findPresentingCaptainMessage(
  bb: Pick<BbPluginApi, "sdk">,
  ask: Pick<Ask, "id" | "captainId" | "taskKey" | "askedAt">,
  signal?: AbortSignal,
): Promise<number | null> {
  const candidates: AgentMessageEvent[] = [];
  let beforeSeq: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    let rows: readonly RawThreadEvent[];
    try {
      rows = await bb.sdk.threads.events.list({
        threadId: ask.captainId,
        types: ["item/completed"],
        order: "desc",
        limit: EVENT_PAGE_LIMIT,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        signal,
      });
    } catch {
      return null;
    }
    if (rows.length === 0) break;
    const { reachedBeforeAsk, lowestSeq } = scanEventPage(rows, ask.askedAt, candidates);
    const exhausted =
      reachedBeforeAsk ||
      rows.length < Number(EVENT_PAGE_LIMIT) ||
      lowestSeq === null ||
      lowestSeq <= 0;
    if (exhausted) break;
    beforeSeq = String(lowestSeq);
  }
  candidates.sort((a, b) => a.seq - b.seq);
  const found = candidates.find((candidate) =>
    matchesAskMessage(candidate.text, { askId: ask.id, taskKey: ask.taskKey }),
  );
  return found?.seq ?? null;
}

async function resolveCrewFinalReportFallback(
  deps: Pick<CommandDeps, "tracker">,
  ask: Pick<Ask, "captainId" | "taskKey" | "head">,
): Promise<ShipReviewLink | null> {
  if (ask.taskKey === null) return null;
  const task = await deps.tracker.getTaskByKey(ask.taskKey).catch(() => null);
  if (task === null) return null;
  const comments = await deps.tracker.listComments(task.id).catch(() => []);
  const report = pickCrewFinalReport(comments, ask.captainId, ask.head);
  if (report === null) return null;
  const attachments: ShipReportAttachment[] = (report.attachments ?? []).map((att) => ({
    id: att.id,
    fileName: att.fileName,
    mime: att.mime,
    sizeBytes: att.sizeBytes,
    isImage: att.isImage,
    url: taskAttachmentDownloadUrl(att.id),
  }));
  return {
    kind: "task-report",
    taskKey: ask.taskKey,
    taskHref: taskDetailUrl(ask.taskKey),
    commentId: report.id,
    authorName: report.authorName,
    body: report.body.slice(0, MAX_REPORT_BODY_CHARS),
    attachments,
  };
}

/**
 * Resolves the review jump target for a ship ask:
 * 1. Explicit override (`ask.messageSeq` set via `bb captain ask link`),
 * 2. Auto-resolved first Captain message after `ask.askedAt` naming ask id or task key,
 * 3. Fallback to the crew's `Final:` report comment + attachments on the task,
 * 4. Null when none is available.
 */
export async function resolveReviewLink(
  deps: Pick<CommandDeps, "bb" | "tracker">,
  ask: Pick<Ask, "id" | "captainId" | "taskKey" | "head" | "askedAt" | "messageSeq">,
  signal?: AbortSignal,
): Promise<ShipReviewLink | null> {
  if (ask.messageSeq !== null) {
    return { kind: "message", threadId: ask.captainId, seq: ask.messageSeq };
  }
  const messageSeq = await findPresentingCaptainMessage(deps.bb, ask, signal);
  if (messageSeq !== null) {
    return { kind: "message", threadId: ask.captainId, seq: messageSeq };
  }
  return resolveCrewFinalReportFallback(deps, ask);
}

/** Looks up the Implement crew thread id for a task, or null when unavailable. */
async function findImplementThreadId(
  deps: Pick<CommandDeps, "bb" | "store" | "tasks">,
  captainId: string,
  taskKey: string | null,
): Promise<string | null> {
  if (taskKey === null) return null;
  const crew = await readCrew(deps, captainId).catch(() => []);
  const liveImpl = crewOnTask(crew, taskKey, "implement", { includeErrored: true })[0];
  const anyImpl =
    liveImpl ??
    crew.find(
      (member) =>
        member.role === "implement" && member.rows.some((row) => row.task.key === taskKey),
    );
  return anyImpl?.thread.id ?? null;
}

/** Resolves both ship-ask links in parallel with bounded deadlines. */
export async function resolveShipLinks(
  deps: Pick<CommandDeps, "bb" | "store" | "tasks" | "tracker">,
  ask: Pick<Ask, "id" | "captainId" | "taskKey" | "head" | "askedAt" | "messageSeq">,
  summary: ShipSummary | null,
  signal?: AbortSignal,
): Promise<ShipLinks> {
  let cachedImplThread: Promise<string | null> | null = null;
  const getImplementThreadId = () =>
    (cachedImplThread ??= findImplementThreadId(deps, ask.captainId, ask.taskKey));
  const [sourceControl, review] = await Promise.all([
    summary === null
      ? Promise.resolve(null)
      : resolveSourceControlLink(deps.bb, summary, getImplementThreadId, signal),
    resolveReviewLink(deps, ask, signal),
  ]);
  return { sourceControl, review };
}
