/**
 * The plugin's RPC handlers (src/shared/contract.ts): the linked-issue card's
 * two reads, and starting a session from bb.
 *
 * - `linkedIssue` answers from bb's own session rows, with no Linear call, so
 *   the card knows at once whether a thread has an issue at all.
 * - `issueState` reads the issue's workflow state from Linear as the app,
 *   admitted as a streamed post (it never spends the tokens kept for a
 *   session's exactly-once writes). One read per workspace and issue serves
 *   every thread on it, reused for STATE_TTL_MS. A failed read is not
 *   cached, so a retry reaches Linear; it keeps the last state, marked stale.
 * - `issueChanged` drops an issue's read after bb changed the issue (a tool,
 *   or the move when a session starts) and refreshes every card on it. A read
 *   already in flight then answers its callers but is not cached.
 */
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { redactInbound } from "./inbound-redact.ts";
import { contract, type IssueStateRead, type LinkedIssue, linkedTag } from "../shared/contract.ts";
import type { IssueApi } from "./issue-api.ts";
import type { Linear } from "./linear.ts";
import type { StartInput, StartResult } from "./outbound.ts";
import type { IssueLink } from "./session-store.ts";
import type { Store } from "./store.ts";
import { registerDataRpc } from "./data-rpc.ts";
import { dataFeed } from "./data-feed.ts";
import { registerIssues } from "./issues/rpc.ts";
import { describeFailure } from "./tools.ts";

/** How long a read issue state is reused. */
export const STATE_TTL_MS = 60_000;

/** Linear's issue URL for an identifier, built from checked parts only. */
export function issueUrl(urlKey: string, identifier: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(urlKey)) return null;
  if (!/^[A-Z][A-Z0-9_]{0,9}-\d{1,9}$/.test(identifier)) return null;
  return `https://linear.app/${urlKey}/issue/${identifier}`;
}

export interface RpcDeps {
  runtime: PluginRuntime<Linear>;
  store: Store;
  issues: IssueApi;
  now: () => number;
  startSession: (input: StartInput) => Promise<StartResult>;
  /** Values that must never reach the card: settings secrets and every token. */
  secrets: () => readonly string[];
}

export function registerRpc(bb: BbPluginApi, deps: RpcDeps) {
  const { store, now } = deps;
  /** Reads by `org:issue`: the last good state, and when it was read. */
  const states = new Map<string, { at: number; state: NonNullable<IssueStateRead["state"]> }>();
  const inFlight = new Map<string, Promise<IssueStateRead>>();
  /** Bumped when an issue changes, so a read that started before is not cached. */
  const generation = new Map<string, number>();
  const keyOf = (session: IssueLink) =>
    `${session.organizationId}:${session.issueId ?? session.issueIdentifier}`;

  const linkedIssue = (threadId: string): LinkedIssue => {
    const session = store.issueLink(threadId);
    if (session === null) return null;
    const install = store.installation(session.organizationId);
    const identifier = session.issueIdentifier;
    const url = install === null ? null : issueUrl(install.organizationUrlKey, identifier);
    if (url === null) return null;
    // Redacted again on the way out, so a title stored before titles were redacted is covered.
    const title =
      session.issueTitle === null ? null : redactInbound(session.issueTitle, deps.secrets());
    return { identifier, title, url };
  };

  const readState = async (session: IssueLink, key: string): Promise<IssueStateRead> => {
    const started = generation.get(key) ?? 0;
    const result = await deps.runtime.run(
      Effect.result(
        deps.issues.issueState(session.organizationId, session.issueId ?? session.issueIdentifier, {
          stream: true,
        }),
      ),
    );
    if (result._tag === "Success") {
      if ((generation.get(key) ?? 0) === started) {
        states.set(key, { at: now(), state: result.success.state });
      }
      return { state: result.success.state, stale: false, error: null };
    }
    const previous = states.get(key)?.state ?? null;
    return {
      state: previous,
      stale: previous !== null,
      error: describeFailure(result.failure, false),
    };
  };

  const issueState = async (threadId: string): Promise<IssueStateRead> => {
    const session = store.issueLink(threadId);
    if (session === null) return { state: null, stale: false, error: null };
    const key = keyOf(session);
    const cached = states.get(key);
    if (cached !== undefined && now() - cached.at < STATE_TTL_MS) {
      return { state: cached.state, stale: false, error: null };
    }
    const running = inFlight.get(key);
    if (running !== undefined) return running;
    const read = readState(session, key).finally(() => {
      if (inFlight.get(key) === read) inFlight.delete(key);
    });
    inFlight.set(key, read);
    return read;
  };

  /**
   * What the card gets, with Linear's text (the state's name, a failure's
   * message) redacted against the current secrets: fresh, cached and shared
   * reads alike, since the cache holds Linear's answer as it came.
   */
  const sanitized = (read: IssueStateRead): IssueStateRead => {
    const secrets = deps.secrets();
    return {
      ...read,
      state:
        read.state === null
          ? null
          : { ...read.state, name: redactInbound(read.state.name, secrets) },
      error: read.error === null ? null : redactInbound(read.error, secrets),
    };
  };

  bb.rpc.register(contract, {
    linkedIssue: async ({ threadId }) => linkedIssue(threadId),
    issueState: async ({ threadId }) => sanitized(await issueState(threadId)),
    startSession: async (input) => {
      const result = await deps.startSession(input);
      return result;
    },
  });

  return {
    /** The thread's card reads are stale: a session linked to it. */
    linked: (threadId: string) => {
      bb.rpc.experimental_invalidate([linkedTag(threadId)]);
    },
    /** bb changed the issue: its read is stale, and so is every card on it. */
    issueChanged: (organizationId: string, issueId: string) => {
      const key = `${organizationId}:${issueId}`;
      states.delete(key);
      inFlight.delete(key);
      generation.set(key, (generation.get(key) ?? 0) + 1);
      const tags = store.threadsOnIssue(organizationId, issueId).map(linkedTag);
      if (tags.length > 0) bb.rpc.experimental_invalidate(tags);
    },
  };
}

export function registerData(
  bb: BbPluginApi,
  runtime: RpcDeps["runtime"],
  store: RpcDeps["store"],
  fetch: typeof globalThis.fetch,
  wake: () => void,
  settings: Parameters<typeof registerDataRpc>[5],
) {
  const feed = dataFeed(bb, store, (notice) => issues.notify(notice));
  const data = registerDataRpc(bb, runtime, store, fetch, feed.subscribe, settings);
  const issues = registerIssues(bb, data.call);
  return {
    data,
    issues,
    appended: (event: Parameters<typeof feed.append>[0]) => {
      wake();
      feed.append(event);
    },
  };
}
