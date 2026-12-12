/**
 * `bb linear session start <ISSUE> [--thread <id>]` and its RPC: start a
 * Linear agent session on an existing issue for an existing bb thread, then
 * mirror the thread into it like any session (mirror.ts).
 *
 * 1. Check the thread (it exists, is not archived, has no session yet) and
 *    the issue (it exists and its team was granted; issue-api.ts).
 * 2. Record a claim (session-store.ts `putClaim`): everything the session's
 *    row will hold, with the thread's last event seq as the mirror's start,
 *    so the thread's history never posts and only what follows does. The
 *    issue title is redacted before it is stored.
 * 3. `agentSessionCreateOnIssue` creates the session. While it runs, ingest
 *    holds every `created` webhook for the issue (sessions.ts): bb cannot
 *    yet tell its own session from anyone else's.
 * 4. The answer's session id is recorded for the thread, the claim dropped,
 *    and the held webhooks released: this session's is then a duplicate, and
 *    every other one (an automation's, another thread's) takes the usual
 *    path unchanged. Nothing is mirrored or posted before this.
 * 5. The ack lane posts the session's first thought, then the start lane
 *    links the thread and moves a backlog or unstarted issue to started, as
 *    for a session Linear starts.
 *
 * The create takes no client id, so it is never retried on its own. When it
 * fails or its answer is lost, the claim is dropped and everything held is
 * released; a session Linear did make is then handled like any other Linear
 * session, with a thread of its own, and the caller is told it may exist.
 *
 * One start at a time per thread and per issue, held in process for the
 * whole start: a second one fails at once. The claim is checked and written
 * in one transaction, so an issue has at most one create in flight.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { redactInbound } from "./inbound-redact.ts";
import { type IssueApi, type IssueError, type IssueScope, issueRef } from "./issue-api.ts";
import type { Linear } from "./linear.ts";
import type { ClaimOutcome, SessionClaim, SessionRow } from "./session-store.ts";
import { threadUrl } from "./sessions.ts";
import { bbBaseUrl, type Settings } from "./settings.ts";
import { errorText } from "./steps.ts";
import type { Store } from "./store.ts";
import { describeFailure, targetFor } from "./tools.ts";

export interface StartInput {
  threadId: string;
  issue: string;
  /** The workspace's URL key, when several are installed. */
  workspace?: string;
}

export type StartResult =
  | {
      ok: true;
      sessionId: string;
      sessionUrl: string | null;
      issue: { identifier: string; title: string; url: string };
    }
  | { ok: false; error: string; mayExist?: boolean };

type Run = <A, E>(effect: Effect.Effect<A, E, Linear>) => Promise<A>;
type ThreadResponse = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

export interface OutboundDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads">;
  store: Store;
  issues: IssueApi;
  now: () => number;
  settings: () => Settings;
  appUrl: () => string | null;
  /** Starts mirroring a session's thread and refreshes its card (session-runtime.ts). */
  track: (session: SessionRow) => void;
  /** Values that must never reach a caller: settings secrets and every token. */
  secrets: () => readonly string[];
  /** Wakes the scheduler, whose ingest then takes the webhooks held for a create. */
  wake: () => void;
}

/** The result with Linear's text in it (the title, Linear's messages) redacted: agents run this. */
const redacted = (result: StartResult, secrets: readonly string[]): StartResult =>
  result.ok
    ? { ...result, issue: { ...result.issue, title: redactInbound(result.issue.title, secrets) } }
    : { ...result, error: redactInbound(result.error, secrets) };

export function outboundSessions(deps: OutboundDeps) {
  const { store, issues, now } = deps;

  /** The thread, or why a session cannot start on it. */
  const readThread = async (
    threadId: string,
  ): Promise<{ thread: ThreadResponse } | { error: string }> => {
    try {
      const thread = await deps.sdk.threads.get({ threadId });
      if (thread.deletedAt != null) return { error: `bb thread ${threadId} was deleted.` };
      if (thread.archivedAt != null) return { error: `bb thread ${threadId} is archived.` };
      return { thread };
    } catch (error) {
      return { error: `bb has no thread ${threadId} (${errorText(error)}).` };
    }
  };

  /** The thread's last event seq: the mirror reads only what comes after it. */
  const lastSeq = async (threadId: string) => {
    const [last] = (await deps.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: 1,
    })) as unknown as Array<{ seq: number | string }>;
    return Number(last?.seq ?? 0);
  };

  /** Why `input` cannot start now, checked from bb's own records; else its workspace and issue. */
  const precheck = async (
    input: StartInput,
  ): Promise<{ error: string } | { ref: string; organizationId: string }> => {
    const { threadId } = input;
    const existing = store.sessionByThread(threadId);
    if (existing !== null) {
      const where = existing.sessionUrl ? ` (${existing.sessionUrl})` : "";
      return {
        error: `This bb thread is already linked to the Linear session on ${existing.issueIdentifier ?? "an issue"}${where}; a thread links to one session.`,
      };
    }
    const pending = store.claim(threadId);
    if (pending !== null) {
      return {
        error: `A Linear session for this thread is being created on ${pending.issueIdentifier}; wait for it and check \`bb linear status\`.`,
      };
    }
    const ref = issueRef(input.issue);
    if (ref === null) {
      return {
        error: `"${input.issue}" is not a Linear issue identifier (such as ENG-123) or issue id.`,
      };
    }
    // A thread spawned for a Linear session that bb has not linked yet belongs to that session.
    const metadata = await deps.sdk.threads
      .getPluginMetadata({ threadId })
      .then((found): Record<string, unknown> | null => found)
      .catch(() => null);
    if (metadata === null) {
      return {
        error:
          "bb could not read whether this thread belongs to a Linear session; try again shortly.",
      };
    }
    if (typeof metadata.linearAgentSessionId === "string" && metadata.linearAgentSessionId) {
      return {
        error:
          "This bb thread was started for a Linear session that bb is still linking to it; a thread links to one session. Check `bb linear status`.",
      };
    }
    const target = targetFor(store, threadId, input.workspace);
    if (!target.ok) return { error: target.error };
    return { ref, organizationId: target.install.organizationId };
  };

  /** Linear answered the create with a refusal, so no session exists; else it may. */
  const definitelyRefused = (error: IssueError) =>
    error._tag === "LinearRateLimited" ||
    error._tag === "TokenUnavailable" ||
    error._tag === "LinearUnauthorized" ||
    (error._tag === "LinearGraphqlError" && error.status < 500);

  /** Why a claim was refused, for the caller. */
  const claimRefusal = (outcome: Exclude<ClaimOutcome, { ok: true }>, identifier: string) => {
    switch (outcome.reason) {
      case "thread-linked":
        return "This bb thread is already linked to a Linear session; a thread links to one session.";
      case "thread-claimed":
        return "Another start for this thread is in flight; try again shortly.";
      case "issue-claimed":
        return `bb thread ${outcome.other.threadId} is creating a Linear session on ${identifier}; try again once it finishes.`;
    }
  };

  /**
   * Creates the session for `claim` and links exactly the id Linear answers.
   * However it ends, the claim is dropped and ingest woken, so the webhooks
   * held for the issue go on.
   */
  const create = async (
    claim: SessionClaim,
    issue: { id: string; identifier: string; title: string; url: string },
    run: Run,
  ): Promise<StartResult> => {
    try {
      return await createAndLink(claim, issue, run);
    } finally {
      store.dropClaim(claim.threadId);
      deps.wake();
    }
  };

  const createAndLink = async (
    claim: SessionClaim,
    issue: { id: string; identifier: string; title: string; url: string },
    run: Run,
  ): Promise<StartResult> => {
    const created = await run(Effect.result(issues.createSession(claim.organizationId, issue.id)));
    if (created._tag === "Failure") {
      const error = created.failure;
      if (definitelyRefused(error)) return { ok: false, error: describeFailure(error, false) };
      return {
        ok: false,
        mayExist: true,
        error: `Linear did not answer (${error.message}), so a session may exist on ${issue.identifier} without being linked to this thread; if Linear announces it, bb handles it like any Linear session, in a thread of its own. Check \`bb linear status\` before starting again.`,
      };
    }
    const session = created.success;
    const sessionUrl = session.url ?? null;
    const outcome = store.insertOutboundSession(
      { sessionId: session.id, sessionUrl },
      claim,
      now(),
    );
    const row = store.session(session.id);
    if (outcome === "thread-taken" || row === null || row.threadId !== claim.threadId) {
      return {
        ok: false,
        error: `Linear created the session ${session.id} on ${issue.identifier}, but bb has ${outcome === "thread-taken" ? "this thread linked to another session" : "that session on another thread"}, so it is not linked here. \`bb linear status\` shows what each thread is linked to.`,
      };
    }
    if (outcome === "inserted") deps.track(row);
    return {
      ok: true,
      sessionId: session.id,
      sessionUrl,
      issue: { identifier: issue.identifier, title: issue.title, url: issue.url },
    };
  };

  /** Threads and `org:issue` keys with a start running in this process. */
  const threads = new Set<string>();
  const issuesStarting = new Set<string>();

  const startLocked = async (input: StartInput, run: Run): Promise<StartResult> => {
    const { threadId } = input;
    const checked = await precheck(input);
    if ("error" in checked) return { ok: false, error: checked.error };
    const { ref, organizationId } = checked;

    const read = await readThread(threadId);
    if ("error" in read) return { ok: false, error: read.error };
    const { thread } = read;

    const scoped = await run(Effect.result(issues.sessionTarget(organizationId, ref)));
    if (scoped._tag === "Failure") {
      return { ok: false, error: describeFailure(scoped.failure, false) };
    }
    const issue = scoped.success;
    // Keyed by the issue's id, so ENG-42 and its UUID are one issue.
    const issueKey = `${organizationId}:${issue.id}`;
    if (issuesStarting.has(issueKey)) {
      return {
        ok: false,
        error: `Another bb thread is starting a Linear session on ${issue.identifier}; try again once it finishes.`,
      };
    }
    issuesStarting.add(issueKey);
    try {
      return await claimAndCreate(input, organizationId, thread, issue, run);
    } finally {
      issuesStarting.delete(issueKey);
    }
  };

  const claimAndCreate = async (
    input: StartInput,
    organizationId: string,
    thread: ThreadResponse,
    issue: IssueScope,
    run: Run,
  ): Promise<StartResult> => {
    const { threadId } = input;
    let cursorSeq: number;
    try {
      cursorSeq = await lastSeq(threadId);
    } catch (error) {
      return { ok: false, error: `Could not read the thread's events: ${errorText(error)}` };
    }
    const claim: SessionClaim = {
      threadId,
      organizationId,
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      issueTitle: redactInbound(issue.title, deps.secrets()),
      teamKey: issue.team.key,
      projectId: thread.projectId,
      environmentId: thread.environmentId ?? null,
      threadUrl: threadUrl(bbBaseUrl(deps.settings(), deps.appUrl()), thread.projectId, threadId),
      cursorSeq,
      createdAt: now(),
    };
    const claimed = store.putClaim(claim);
    if (!claimed.ok) return { ok: false, error: claimRefusal(claimed, issue.identifier) };
    return create(claim, issue, run);
  };

  return async function start(input: StartInput, run: Run): Promise<StartResult> {
    if (threads.has(input.threadId)) {
      return {
        ok: false,
        error: "A Linear session start for this thread is already running; wait for it.",
      };
    }
    threads.add(input.threadId);
    try {
      return redacted(await startLocked(input, run), deps.secrets());
    } finally {
      threads.delete(input.threadId);
    }
  };
}
