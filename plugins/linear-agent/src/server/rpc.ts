/**
 * The plugin's RPC handlers (src/shared/contract.ts): the linked-issue card's
 * two reads, and starting a session from bb.
 *
 * - `linkedIssue` answers from bb's own session rows, with no Linear call, so
 *   the card knows at once whether a thread has an issue at all.
 * - `issueState` reads the issue's workflow state from Linear as the app,
 *   admitted as a streamed post (it never spends the tokens kept for a
 *   session's exactly-once writes), reused for STATE_TTL_MS, one read per
 *   thread at a time. A failed read keeps the last state, marked stale.
 */
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { contract, type IssueStateRead, type LinkedIssue, linkedTag } from "../shared/contract.ts";
import type { IssueApi } from "./issue-api.ts";
import type { Linear } from "./linear.ts";
import type { StartInput, StartResult } from "./outbound.ts";
import type { SessionRow } from "./session-store.ts";
import type { Store } from "./store.ts";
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
}

export function registerRpc(bb: BbPluginApi, deps: RpcDeps) {
  const { store, now } = deps;
  const states = new Map<string, { at: number; read: IssueStateRead }>();
  const inFlight = new Map<string, Promise<IssueStateRead>>();

  /** The thread's session, when it has an issue the card can show. */
  const linkedSession = (threadId: string): SessionRow | null => {
    const session = store.sessionByThread(threadId);
    return session !== null && session.issueIdentifier !== null ? session : null;
  };

  const linkedIssue = (threadId: string): LinkedIssue => {
    const session = linkedSession(threadId);
    if (session === null) return null;
    const install = store.installation(session.organizationId);
    const identifier = session.issueIdentifier!;
    const url = install === null ? null : issueUrl(install.organizationUrlKey, identifier);
    if (url === null) return null;
    return { identifier, title: session.issueTitle, url };
  };

  const readState = async (session: SessionRow): Promise<IssueStateRead> => {
    const previous = states.get(session.threadId!)?.read.state ?? null;
    const result = await deps.runtime.run(
      Effect.result(
        deps.issues.issueState(
          session.organizationId,
          session.issueId ?? session.issueIdentifier!,
          {
            stream: true,
          },
        ),
      ),
    );
    const read: IssueStateRead =
      result._tag === "Success"
        ? { state: result.success.state, stale: false, error: null }
        : {
            state: previous,
            stale: previous !== null,
            error: describeFailure(result.failure, false),
          };
    states.set(session.threadId!, { at: now(), read });
    return read;
  };

  const issueState = async (threadId: string): Promise<IssueStateRead> => {
    const session = linkedSession(threadId);
    if (session === null) return { state: null, stale: false, error: null };
    const cached = states.get(threadId);
    if (cached !== undefined && now() - cached.at < STATE_TTL_MS) return cached.read;
    const running = inFlight.get(threadId);
    if (running !== undefined) return running;
    const read = readState(session).finally(() => inFlight.delete(threadId));
    inFlight.set(threadId, read);
    return read;
  };

  bb.rpc.register(contract, {
    linkedIssue: async ({ threadId }) => linkedIssue(threadId),
    issueState: async ({ threadId }) => issueState(threadId),
    startSession: async (input) => {
      const result = await deps.startSession(input);
      return result;
    },
  });

  return {
    /** The thread's card reads are stale: a session linked or its state changed. */
    linked: (threadId: string) => {
      states.delete(threadId);
      bb.rpc.experimental_invalidate([linkedTag(threadId)]);
    },
  };
}
