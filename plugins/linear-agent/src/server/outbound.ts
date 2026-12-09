/**
 * `bb linear session start <ISSUE> [--thread <id>]` and its RPC: start a
 * Linear agent session on an existing issue for an existing bb thread, then
 * mirror the thread into it like any session (mirror.ts).
 *
 * 1. Check the thread (it exists, is not archived, has no session yet) and
 *    the issue (it exists and its team was granted; issue-api.ts).
 * 2. Record a claim (session-store.ts `putClaim`): everything the session's
 *    row will hold, with the thread's last event seq as the mirror's start,
 *    so the thread's history never posts and only what follows does.
 * 3. `agentSessionCreateOnIssue` creates the session. Its answer, or a
 *    `created` webhook that comes first (sessions.ts `adoptClaimed`),
 *    records the row; the other finds it there.
 * 4. The ack lane posts the session's first thought, then the start lane
 *    links the thread and moves a backlog or unstarted issue to started, as
 *    for a session Linear starts.
 *
 * The create takes no client id, so it is never retried on its own: a lost
 * answer may still have created the session. The claim then stays, so its
 * `created` webhook is adopted when it comes, and the caller is told the
 * session may exist.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { type IssueApi, type IssueError, issueRef } from "./issue-api.ts";
import type { Linear } from "./linear.ts";
import type { SessionClaim, SessionRow } from "./session-store.ts";
import { threadUrl } from "./sessions.ts";
import { bbBaseUrl, type Settings } from "./settings.ts";
import { errorText } from "./steps.ts";
import type { Store } from "./store.ts";
import { describeFailure, targetFor } from "./tools.ts";

/** A claim younger than this is a start still in flight; an older one was lost. */
export const CLAIM_IN_FLIGHT_MS = 2 * 60_000;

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
}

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
      limit: "1",
    })) as unknown as Array<{ seq: number | string }>;
    return Number(last?.seq ?? 0);
  };

  /** Why `input` cannot start now, checked from bb's own records; else its workspace and issue. */
  const precheck = (
    input: StartInput,
  ): { error: string } | { ref: string; organizationId: string; lostClaim: boolean } => {
    const { threadId } = input;
    const existing = store.sessionByThread(threadId);
    if (existing !== null) {
      const where = existing.sessionUrl ? ` (${existing.sessionUrl})` : "";
      return {
        error: `This bb thread is already linked to the Linear session on ${existing.issueIdentifier ?? "an issue"}${where}; a thread links to one session.`,
      };
    }
    const pending = store.claim(threadId);
    if (pending !== null && now() - pending.createdAt < CLAIM_IN_FLIGHT_MS) {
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
    const target = targetFor(store, threadId, input.workspace);
    if (!target.ok) return { error: target.error };
    return { ref, organizationId: target.install.organizationId, lostClaim: pending !== null };
  };

  /** Linear answered the create with a refusal, so no session exists; else it may. */
  const definitelyRefused = (error: IssueError) =>
    error._tag === "LinearRateLimited" ||
    error._tag === "TokenUnavailable" ||
    error._tag === "LinearUnauthorized" ||
    (error._tag === "LinearGraphqlError" && error.status < 500);

  /** Creates the session for `claim` and records it; the claim stays when the outcome is unknown. */
  const create = async (
    claim: SessionClaim,
    issue: { id: string; identifier: string; title: string; url: string },
    run: Run,
  ): Promise<StartResult> => {
    const created = await run(Effect.result(issues.createSession(claim.organizationId, issue.id)));
    if (created._tag === "Failure") {
      const error = created.failure;
      if (definitelyRefused(error)) {
        store.dropClaim(claim.threadId);
        return { ok: false, error: describeFailure(error, false) };
      }
      return {
        ok: false,
        mayExist: true,
        error: `Linear did not answer (${error.message}), so the session may exist on ${issue.identifier}. bb links it to this thread if Linear announces it; check \`bb linear status\` before starting again.`,
      };
    }
    const session = created.success;
    const sessionUrl = session.url ?? null;
    store.insertOutboundSession({ sessionId: session.id, sessionUrl }, claim, now());
    const row = store.session(session.id);
    if (row?.threadId === claim.threadId) deps.track(row);
    return {
      ok: true,
      sessionId: session.id,
      sessionUrl,
      issue: { identifier: issue.identifier, title: issue.title, url: issue.url },
    };
  };

  return async function start(input: StartInput, run: Run): Promise<StartResult> {
    const { threadId } = input;
    const checked = precheck(input);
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

    let cursorSeq: number;
    try {
      cursorSeq = await lastSeq(threadId);
    } catch (error) {
      return { ok: false, error: `Could not read the thread's events: ${errorText(error)}` };
    }
    // A lost earlier attempt's claim is replaced; its webhook, if it comes,
    // finds this thread linked and is left alone.
    if (checked.lostClaim) store.dropClaim(threadId);
    const claim: SessionClaim = {
      threadId,
      organizationId,
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      teamKey: issue.team.key,
      projectId: thread.projectId,
      environmentId: thread.environmentId ?? null,
      threadUrl: threadUrl(bbBaseUrl(deps.settings(), deps.appUrl()), thread.projectId, threadId),
      cursorSeq,
      createdAt: now(),
    };
    if (!store.putClaim(claim)) {
      return { ok: false, error: "Another start for this thread is in flight; try again shortly." };
    }
    return create(claim, issue, run);
  };
}
