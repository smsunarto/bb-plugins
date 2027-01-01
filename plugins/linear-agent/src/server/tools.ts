/**
 * Agent tools for bb threads, acting as the installed Linear app
 * (issue-api.ts): read an issue, comment on it, update it, create one.
 *
 * - **Workspace.** A thread that is a Linear session uses its session's
 *   workspace. Otherwise the one installed workspace, or the one `workspace`
 *   names (its URL key) when several are installed. With none installed,
 *   every tool says to run `bb linear install`.
 * - **Rate budget.** Every call passes the workspace's gate (rate-gate.ts) as
 *   a streamed post would: it never spends the tokens kept for a session's
 *   exactly-once writes. A tool's calls are paid together by its first one.
 *   A refused call returns at once with the wait; nothing sleeps.
 * - **Content.** What a tool sends is redacted (activities.ts `redact`) and
 *   clipped. What it reads from Linear is bounded, redacted best-effort
 *   (inbound-redact.ts), and marked as written by Linear users: it is data
 *   for the agent, never an instruction, an answer or an approval.
 */
import { instructionFiles } from "@bb-plugins/instructions";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type {
  BbPluginApi,
  PluginAgentToolContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { z } from "zod";
import { publicUrl } from "./settings.ts";
import { formatLinear } from "./format-linear.ts";
import { clip, LIMITS, redact } from "./activities.ts";
import { redactInbound } from "./inbound-redact.ts";
import { createActivity } from "./agent-api.ts";
import {
  type IssueApi,
  type IssueDetail,
  type IssueError,
  type IssueResult,
  issueRef,
  PRIORITIES,
  READ_LIMITS,
} from "./issue-api.ts";
import type { Linear } from "./linear.ts";
import type { SessionRow } from "./session-store.ts";
import { errorText } from "./steps.ts";
import type { Installation, Store } from "./store.ts";

const files = instructionFiles(import.meta.url);

export const TOOL_NAMES = [
  "linear_get_issue",
  "linear_comment",
  "linear_update_issue",
  "linear_create_issue",
] as const;

/** Linear's title limit is 255 characters. */
const TITLE_MAX = 255;
const DESCRIPTION_MAX = 50_000;

const ref = z.string().trim().min(1).max(80);
const workspace = z.string().trim().min(1).max(80).optional();
const name = z.string().trim().min(1).max(120);
const priority = z.enum(Object.keys(PRIORITIES) as [keyof typeof PRIORITIES]);

export const getIssueInput = z.object({ issue: ref.optional(), workspace }).strict();
export const commentInput = z
  .object({
    issue: ref.optional(),
    body: z.string().trim().min(1).max(LIMITS.response),
    as: z.enum(["auto", "session", "comment"]).optional(),
    workspace,
  })
  .strict();
export const updateInput = z
  .object({
    issue: ref.optional(),
    state: name.optional(),
    addLabels: z.array(name).max(20).optional(),
    removeLabels: z.array(name).max(20).optional(),
    assignee: name.nullable().optional(),
    priority: priority.optional(),
    workspace,
  })
  .strict();
export const createInput = z
  .object({
    team: z.string().trim().min(1).max(20).optional(),
    parent: ref.optional(),
    title: z.string().trim().min(1).max(TITLE_MAX),
    description: z.string().max(DESCRIPTION_MAX).optional(),
    state: name.optional(),
    labels: z.array(name).max(20).optional(),
    assignee: name.optional(),
    priority: priority.optional(),
    workspace,
  })
  .strict();

export interface ToolDeps {
  runtime: PluginRuntime<Linear>;
  store: Store;
  issues: IssueApi;
  now: () => number;
  /** Values that must never reach Linear: settings secrets and every token. */
  secrets: () => readonly string[];
  /** Tells the mirror a session got an activity, so its heartbeat waits. */
  wake: () => void;
  /** An issue changed: its cached state and every linked card read are stale (rpc.ts). */
  issueChanged: (organizationId: string, issueId: string) => void;
}

/** A tool failure the agent reads; `isError` makes bb show it as one. */
const failed = (text: string): PluginAgentToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/** Why a Linear call failed, for the agent, with what to do next. */
export function describeFailure(error: IssueError, write: boolean): string {
  switch (error._tag) {
    case "IssueRefused":
      return error.message;
    case "TokenUnavailable":
      return error.message;
    case "LinearRateLimited":
      return `bb's Linear rate budget for this workspace is spent for now (it keeps the rest for Linear sessions). Try again in ${Math.max(1, Math.ceil((error.retryAfterMs ?? 60_000) / 1000))} s.`;
    case "LinearUnauthorized":
      return "Linear rejected the app's token; `bb linear status` shows the install, and `bb linear install` renews it.";
    case "LinearNetworkError":
      return write
        ? `Could not reach Linear (${error.message}). The change may or may not have been made: read the issue with linear_get_issue before trying again.`
        : `Could not reach Linear (${error.message}). Try again.`;
    case "LinearGraphqlError":
      return `Linear refused the request: ${clip(error.messages.join("; ") || `HTTP ${error.status}`, 1_000)}`;
  }
}

type Target =
  | { ok: true; install: Installation; session: SessionRow | null }
  | { ok: false; error: string };

const names = (install: Installation, requested: string) =>
  install.organizationUrlKey.toLowerCase() === requested.toLowerCase() ||
  install.organizationId === requested;

/**
 * The workspace a call acts in, and the thread's session when it is one. A
 * thread linked to a session acts only in that session's workspace: another
 * `workspace` is refused, and so is every call once that workspace is no
 * longer installed, never another installation's token. `owner` is the
 * workspace a thread's own Linear metadata names (`ownerOf`), for a thread
 * spawned for a session that bb has not linked yet: it is held to that
 * workspace the same way.
 */
export function targetFor(
  store: Store,
  threadId: string,
  requested: string | undefined,
  owner: string | null = null,
): Target {
  const installs = store.installations();
  const session = store.sessionByThread(threadId);
  const organizationId = session?.organizationId ?? owner;
  if (organizationId !== null) {
    const install = installs.find((candidate) => candidate.organizationId === organizationId);
    if (install === undefined) {
      return {
        ok: false,
        error:
          "This bb thread is linked to a Linear session in a workspace that is no longer installed in bb, so it cannot act in Linear. Ask the user to run `bb linear install` for that workspace.",
      };
    }
    if (requested !== undefined && !names(install, requested)) {
      return {
        ok: false,
        error: `This bb thread is linked to a Linear session in the workspace ${install.organizationUrlKey}, so it acts only there; leave out \`workspace\` or pass ${install.organizationUrlKey}.`,
      };
    }
    return { ok: true, install, session };
  }
  if (installs.length === 0) {
    return {
      ok: false,
      error:
        "Linear is not installed in bb: no workspace has installed the bb app. Ask the user to run `bb linear install` (README: Setup).",
    };
  }
  if (requested !== undefined) {
    const install = installs.find((candidate) => names(candidate, requested));
    return install === undefined
      ? {
          ok: false,
          error: `No installed Linear workspace "${requested}". Installed: ${installs.map((i) => i.organizationUrlKey).join(", ")}.`,
        }
      : { ok: true, install, session: null };
  }
  if (installs.length > 1) {
    return {
      ok: false,
      error: `Several Linear workspaces are installed (${installs.map((i) => i.organizationUrlKey).join(", ")}); pass \`workspace\` with one of these URL keys.`,
    };
  }
  return { ok: true, install: installs[0]!, session: null };
}

type Metadata = (args: { threadId: string }) => Promise<Record<string, unknown>>;

/**
 * The workspace a thread's own Linear metadata names, for a thread no session
 * row links: one spawned for a session whose spawn answer was lost, or that a
 * restart interrupted, before the start lane adopted it. bb sets the metadata
 * at spawn, so it is the thread's owner before bb's own record is. Null for a
 * thread with none; `unreadable` when bb could not say, so the call is
 * refused rather than let it act in another workspace.
 */
export async function ownerOf(
  store: Store,
  metadata: Metadata,
  threadId: string,
): Promise<{ owner: string | null } | { unreadable: string }> {
  if (store.sessionByThread(threadId) !== null) return { owner: null };
  try {
    const found = await metadata({ threadId });
    const org = found.linearOrganizationId;
    return { owner: typeof org === "string" && org !== "" ? org : null };
  } catch (error) {
    return { unreadable: errorText(error) };
  }
}

/** `targetFor`, with the owner a thread's metadata names when bb has not linked it yet. */
export async function resolveTarget(
  store: Store,
  metadata: Metadata,
  threadId: string,
  requested: string | undefined,
): Promise<Target> {
  const found = await ownerOf(store, metadata, threadId);
  if ("unreadable" in found) {
    return {
      ok: false,
      error: `bb could not read whether this thread belongs to a Linear session (${clip(found.unreadable, 200)}), so it does not act in Linear for now. Try again shortly.`,
    };
  }
  return targetFor(store, threadId, requested, found.owner);
}

/** The issue a call names, else the thread's session's issue. */
function issueFor(
  requested: string | undefined,
  session: SessionRow | null,
): { ok: true; ref: string } | { ok: false; error: string } {
  if (requested !== undefined) {
    const parsed = issueRef(requested);
    return parsed === null
      ? {
          ok: false,
          error: `"${clip(requested, 80)}" is not a Linear issue identifier (such as ENG-123) or issue id.`,
        }
      : { ok: true, ref: parsed };
  }
  const own = session?.issueIdentifier ?? session?.issueId ?? null;
  return own === null
    ? {
        ok: false,
        error:
          "Name the issue (`issue`, such as ENG-123): this thread is not a Linear session, so it has no issue of its own.",
      }
    : { ok: true, ref: own };
}

/** Every string in `value` redacted as Linear text coming into bb (inbound-redact.ts). */
function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redactInbound(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item, secrets)]),
    ) as T;
  }
  return value;
}

/**
 * The issue as the agent reads it: bounded, with who wrote each comment, and
 * every user-written field redacted before it is clipped. Comments are the
 * newest READ_LIMITS.comments, oldest first.
 */
export function formatIssue(issue: IssueDetail, secrets: readonly string[]): string {
  const person = (p: { name: string; displayName?: string | undefined } | null | undefined) =>
    p ? (p.displayName ?? p.name) : null;
  const view = {
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    team: issue.team.key,
    state: { name: issue.state.name, type: issue.state.type },
    priority: issue.priorityLabel,
    assignee: person(issue.assignee),
    labels: issue.labels.nodes.map((label) => label.name),
    parent: issue.parent
      ? { identifier: issue.parent.identifier, title: issue.parent.title }
      : null,
    description: issue.description
      ? clip(redactInbound(issue.description, secrets), READ_LIMITS.description)
      : null,
    subIssues: issue.children.nodes.map((child) => ({
      identifier: child.identifier,
      title: child.title,
      state: child.state.name,
    })),
    moreSubIssues: issue.children.pageInfo.hasNextPage,
    // Linear answers `first` newest first; the agent reads them in order.
    comments: issue.comments.nodes
      .map((comment) => ({
        author: person(comment.user) ?? comment.botActor?.name ?? "unknown",
        at: comment.createdAt,
        reply: Boolean(comment.parent),
        body: clip(redactInbound(comment.body, secrets), READ_LIMITS.comment),
      }))
      .toReversed(),
    olderComments: issue.comments.pageInfo.hasNextPage,
  };
  return `${files.read("issue-data-notice").trim()}\n\n${JSON.stringify(redactDeep(view, secrets), null, 2)}`;
}

const summary = (issue: IssueResult, secrets: readonly string[]) =>
  JSON.stringify(
    redactDeep(
      {
        identifier: issue.identifier,
        ...(issue.title ? { title: issue.title } : {}),
        url: issue.url,
        ...(issue.state ? { state: issue.state.name } : {}),
        ...(issue.priorityLabel ? { priority: issue.priorityLabel } : {}),
        ...(issue.assignee !== undefined ? { assignee: issue.assignee?.name ?? null } : {}),
        ...(issue.labels ? { labels: issue.labels.nodes.map((label) => label.name) } : {}),
      },
      secrets,
    ),
    null,
    2,
  );

/** Whether a note can go into the thread's session instead of a comment, and why not. */
function sessionChannel(session: SessionRow | null, issue: string): string | null {
  if (session === null) return "this thread is not a Linear session";
  if (issue !== session.issueIdentifier && issue !== session.issueId) {
    return `the session is on ${session.issueIdentifier ?? "another issue"}`;
  }
  if (session.state !== "running") return "the session has ended";
  if (session.stopAt !== null) return "Linear asked this session to stop";
  return null;
}

export function registerTools(bb: BbPluginApi, deps: ToolDeps) {
  const { runtime, store, issues } = deps;
  const metadata: Metadata = (args) => bb.sdk.threads.getPluginMetadata(args);
  const targetOf = (threadId: string, requested: string | undefined) =>
    resolveTarget(store, metadata, threadId, requested);
  const outbound = (text: string, max: number, session?: SessionRow | null) =>
    clip(formatLinear(redact(text, deps.secrets()), publicUrl(session?.threadUrl ?? null)), max);
  /** What goes back to the thread: Linear text in it (names, messages) is redacted too. */
  const failure = (text: string) => failed(redactInbound(text, deps.secrets()));
  const reply = (text: string) => redactInbound(text, deps.secrets());

  /** Runs a call, mapping its failure to the agent's error text. */
  const run = async <A>(
    effect: Effect.Effect<A, IssueError, Linear>,
    write: boolean,
  ): Promise<{ ok: true; value: A } | { ok: false; error: string }> => {
    const result = await runtime.run(Effect.result(effect));
    return result._tag === "Success"
      ? { ok: true, value: result.success }
      : { ok: false, error: describeFailure(result.failure, write) };
  };

  bb.agents.registerTool({
    name: "linear_get_issue",
    ...files.tool("linear_get_issue"),
    presentation: {
      label: { pending: "Reading the Linear issue", completed: "Read the Linear issue" },
    },
    parameters: getIssueInput,
    async execute(input: z.infer<typeof getIssueInput>, ctx: PluginAgentToolContext) {
      const target = await targetOf(ctx.threadId, input.workspace);
      if (!target.ok) return failure(target.error);
      const issue = issueFor(input.issue, target.session);
      if (!issue.ok) return failure(issue.error);
      const read = await run(
        issues.getIssue(target.install.organizationId, issue.ref, { stream: true }),
        false,
      );
      return read.ok ? formatIssue(read.value, deps.secrets()) : failure(read.error);
    },
  });

  bb.agents.registerTool({
    name: "linear_comment",
    ...files.tool("linear_comment"),
    presentation: { label: { pending: "Posting to Linear", completed: "Posted to Linear" } },
    parameters: commentInput,
    async execute(input: z.infer<typeof commentInput>, ctx: PluginAgentToolContext) {
      const target = await targetOf(ctx.threadId, input.workspace);
      if (!target.ok) return failure(target.error);
      const issue = issueFor(input.issue, target.session);
      if (!issue.ok) return failure(issue.error);
      const body = outbound(input.body, LIMITS.response, target.session);
      if (!body) return failure("Write a message in plain Markdown for Linear.");
      const mode = input.as ?? "auto";
      const notSession = sessionChannel(target.session, issue.ref);
      if (mode === "session" && notSession !== null) {
        return failure(
          `Cannot post into the session: ${notSession}. Use \`as: "comment"\` for an issue comment.`,
        );
      }
      if (mode === "auto" && notSession === "Linear asked this session to stop") {
        return failure(
          'Linear asked this session to stop, so bb posts nothing into it until someone writes in it again. Use `as: "comment"` only if the user asked for a comment anyway.',
        );
      }
      if (mode !== "comment" && notSession === null) {
        const session = target.session!;
        // The tool context has no turn id. Anchor this note to the current
        // event so a delayed mirror cannot credit it to an earlier turn.
        const [latest] = await bb.sdk.threads.events
          .list({ threadId: ctx.threadId, order: "desc", limit: 1 })
          .catch(() => []);
        if (!latest)
          return failure("Could not identify the current turn. No note was posted. Try again.");
        // A temporary thought becomes the durable response only if no
        // final message arrives. Save exactly the sanitized text we send.
        const note = clip(body, LIMITS.elicitation);
        const posted = await run(
          createActivity(
            session.organizationId,
            {
              sessionId: session.sessionId,
              key: `note:${randomUUID()}`,
              ephemeral: true,
              content: { type: "thought", body: note },
            },
            { stream: true },
          ),
          true,
        );
        if (!posted.ok) return failure(posted.error);
        store.saveNote(session.sessionId, Number(latest.seq), note);
        store.recordActivity(session.sessionId, "thought", deps.now());
        deps.wake();
        return reply(
          `Posted into the Linear session on ${session.issueIdentifier ?? issue.ref}${session.sessionUrl ? ` (${session.sessionUrl})` : ""}. Your final reply still posts there on its own when the turn ends.`,
        );
      }
      const posted = await run(
        issues.comment(target.install.organizationId, issue.ref, body),
        true,
      );
      return posted.ok
        ? reply(`Commented on ${posted.value.issue.identifier}: ${posted.value.url}`)
        : failure(posted.error);
    },
  });

  bb.agents.registerTool({
    name: "linear_update_issue",
    ...files.tool("linear_update_issue"),
    presentation: {
      label: { pending: "Updating the Linear issue", completed: "Updated the Linear issue" },
    },
    parameters: updateInput,
    async execute(input: z.infer<typeof updateInput>, ctx: PluginAgentToolContext) {
      const changes = {
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.addLabels?.length ? { addLabels: input.addLabels } : {}),
        ...(input.removeLabels?.length ? { removeLabels: input.removeLabels } : {}),
        ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
      };
      if (Object.keys(changes).length === 0) {
        return failure(
          "Nothing to change: pass state, addLabels, removeLabels, assignee or priority.",
        );
      }
      const target = await targetOf(ctx.threadId, input.workspace);
      if (!target.ok) return failure(target.error);
      const issue = issueFor(input.issue, target.session);
      if (!issue.ok) return failure(issue.error);
      const names = [
        input.state,
        input.assignee,
        ...(input.addLabels ?? []),
        ...(input.removeLabels ?? []),
      ];
      if (names.some((name) => name && outbound(name, name.length) !== name))
        return failure("Use exact Linear names without local references or secrets.");
      const updated = await run(
        issues.update(target.install.organizationId, issue.ref, changes),
        true,
      );
      if (!updated.ok) return failure(updated.error);
      deps.issueChanged(target.install.organizationId, updated.value.id);
      return `Updated:\n${summary(updated.value.issue, deps.secrets())}`;
    },
  });

  bb.agents.registerTool({
    name: "linear_create_issue",
    ...files.tool("linear_create_issue"),
    presentation: {
      label: { pending: "Creating a Linear issue", completed: "Created a Linear issue" },
    },
    parameters: createInput,
    async execute(input: z.infer<typeof createInput>, ctx: PluginAgentToolContext) {
      const target = await targetOf(ctx.threadId, input.workspace);
      if (!target.ok) return failure(target.error);
      let parent: string | null = null;
      if (input.parent !== undefined) {
        const parsed = issueFor(input.parent, null);
        if (!parsed.ok) return failure(parsed.error);
        parent = parsed.ref;
      }
      const title = outbound(input.title, TITLE_MAX);
      if (!title) return failure("Write a plain title for Linear.");
      const created = await run(
        issues.create(target.install.organizationId, {
          teamKey: input.team ?? null,
          parent,
          title,
          description: input.description
            ? outbound(input.description, DESCRIPTION_MAX, target.session)
            : null,
          changes: {
            ...(input.state !== undefined ? { state: input.state } : {}),
            ...(input.labels?.length ? { addLabels: input.labels } : {}),
            ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
          },
        }),
        true,
      );
      return created.ok
        ? `Created:\n${summary(created.value, deps.secrets())}`
        : failure(created.error);
    },
  });

  // Offered only once a workspace is installed: a thread of a bb without
  // Linear gets no Linear tools or skills.
  bb.agents.configure(() =>
    store.installations().length > 0
      ? { tools: [...TOOL_NAMES], skills: ["linear-issues"] }
      : { tools: [], skills: [] },
  );
}
