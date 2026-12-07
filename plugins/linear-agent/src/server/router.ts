/**
 * The start lane's routing step: which bb project a new session's thread
 * starts in, by the rules in routing.ts, recorded on the session row. Every
 * call routing makes is best effort: a failed project listing, suggestion
 * query or question falls through to the next rule, and only a named wait
 * (the rate gate's, or Linear's 429) reschedules the step. The rule that chose
 * sticks: a retry or a restart reuses it.
 */
import { Effect } from "effect";
import { createActivity, postActivity, repositorySuggestions } from "./agent-api.ts";
import type { Linear } from "./linear.ts";
import {
  type Candidate,
  candidatesFrom,
  confidentSuggestion,
  matchReply,
  rankSuggestions,
  type RouteRule,
  SELECT_TIMEOUT_MS,
  selectBody,
  type SelectOption,
  selectOptions,
  suggestionCandidates,
} from "./routing.ts";
import type { SessionRow } from "./session-store.ts";
import type { SessionDeps } from "./sessions.ts";
import { mappedProject } from "./settings.ts";
import { errorText, fromLinear, type StepFailed } from "./steps.ts";

/** Where a session's thread starts, or when to look again while a question waits. */
export type Routed = { projectId: string | null } | { waitUntil: number };

export function projectRouter(deps: SessionDeps) {
  const { store, now } = deps;

  /** Records the rule that chose the session's project; the choice sticks across retries. */
  const decide = (
    session: SessionRow,
    rule: RouteRule,
    detail: string,
    projectId: string | null,
  ) => {
    store.patchSession(
      session.sessionId,
      { routeRule: rule, routeDetail: detail, routeState: null, projectId },
      now(),
    );
    return Effect.as(
      Effect.logInfo(
        `Linear session ${session.sessionId}: project ${projectId ?? "(none)"} by ${rule} (${detail})`,
      ),
      { projectId },
    );
  };

  /** The default project, as the last rule: `why` says why it applies. */
  const byDefault = (session: SessionRow, why: string) =>
    decide(session, "default", why, deps.settings().defaultProject || null);

  /** The projects a thread can start in. Best effort: a failed listing offers none. */
  const listCandidates = Effect.tryPromise(() => deps.sdk.projects.list({})).pipe(
    Effect.map((projects) => candidatesFrom(projects as Parameters<typeof candidatesFrom>[0])),
    Effect.catch((error) =>
      Effect.as(
        Effect.logWarning(`Listing bb projects for routing failed: ${errorText(error)}`),
        [] as Candidate[],
      ),
    ),
  );

  /**
   * Linear's repository suggestions for the issue, ranked over `candidates`.
   * Best effort: a failure ranks none, so routing asks instead. Only the rate
   * gate's or Linear's named wait reschedules the step (no attempt spent).
   */
  const suggest = (session: SessionRow, candidates: readonly Candidate[]) =>
    Effect.gen(function* () {
      const repos = suggestionCandidates(candidates);
      if (session.issueId === null || repos.length === 0) return [];
      const answer = yield* repositorySuggestions(
        session.organizationId,
        session.issueId,
        session.sessionId,
        repos,
      ).pipe(Effect.result);
      if (answer._tag === "Success") return rankSuggestions(answer.success, candidates);
      if (answer.failure._tag === "LinearRateLimited") {
        return yield* Effect.fail(
          fromLinear(answer.failure, "asking Linear for repository suggestions"),
        );
      }
      yield* Effect.logWarning(
        `Linear session ${session.sessionId}: repository suggestions failed (${answer.failure._tag}: ${answer.failure.message}); asking instead`,
      );
      return [];
    });

  /**
   * Asks which project to use: a `select` elicitation listing `options`. The
   * question is recorded before it is posted, so a reply that comes at once is
   * taken as its answer. Best effort: when the post fails, the default applies.
   */
  const ask = (session: SessionRow, options: SelectOption[]) =>
    Effect.gen(function* () {
      const at = now();
      const claimed = store.patchSession(
        session.sessionId,
        {
          routeState: "selecting",
          routeOptions: JSON.stringify(options),
          routeSelectAt: at,
          routeReply: null,
        },
        at,
        "new",
      );
      if (!claimed) return { waitUntil: at };
      const posted = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: `select:${at}`,
        content: { type: "elicitation", body: selectBody(session.issueIdentifier) },
        signal: "select",
        signalMetadata: { options: options.map(({ label, value }) => ({ label, value })) },
      }).pipe(Effect.result);
      if (posted._tag === "Failure" && posted.failure._tag === "LinearRateLimited") {
        // Never sent: ask again once the gate or Linear allows.
        store.patchSession(
          session.sessionId,
          { routeState: null, routeOptions: null, routeSelectAt: null },
          now(),
        );
        return yield* Effect.fail(fromLinear(posted.failure, "asking which project to use"));
      }
      if (posted._tag === "Failure") {
        yield* Effect.logWarning(
          `Linear session ${session.sessionId}: asking which project failed (${posted.failure._tag}: ${posted.failure.message}); using the default`,
        );
        // A late pick from a question that did reach Linear is still consumed (`routeOptions`).
        return yield* byDefault(
          store.session(session.sessionId) ?? session,
          "asking which project failed",
        );
      }
      store.recordActivity(session.sessionId, "elicitation", now());
      yield* Effect.logInfo(
        `Linear session ${session.sessionId}: asked which of ${options.length} projects to use`,
      );
      return { waitUntil: at + SELECT_TIMEOUT_MS };
    });

  /**
   * Tells Linear which project the answer (or its absence) chose. Best effort:
   * it takes the session out of `awaitingInput` when the question timed out.
   */
  const announce = (session: SessionRow, option: SelectOption | null, why: string) =>
    createActivity(
      session.organizationId,
      {
        sessionId: session.sessionId,
        key: `routed:${session.routeSelectAt ?? 0}`,
        content: {
          type: "thought",
          body:
            option !== null
              ? `Starting in the bb project ${option.label}.`
              : deps.settings().defaultProject
                ? `${why}, so bb starts in its default project.`
                : `${why}, and bb has no default project.`,
        },
      },
      { stream: true },
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => store.recordActivity(session.sessionId, "thought", now())),
      ),
      Effect.catch((error) =>
        Effect.logDebug(`Routing note for ${session.sessionId} dropped: ${error._tag}`),
      ),
    );

  /** The answer to the project question, its timeout, or the time to look again. */
  const settleQuestion = (session: SessionRow) =>
    Effect.gen(function* () {
      const options = JSON.parse(session.routeOptions ?? "[]") as SelectOption[];
      const at = session.routeSelectAt ?? now();
      if (session.routeReply !== null) {
        const picked = matchReply(session.routeReply, options);
        const decided =
          picked !== null
            ? yield* decide(session, "select", `picked ${picked.label}`, picked.projectId)
            : yield* byDefault(session, "the answer named none of the projects offered");
        yield* announce(session, picked, "Your answer named none of the projects offered");
        return decided;
      }
      if (now() < at + SELECT_TIMEOUT_MS) return { waitUntil: at + SELECT_TIMEOUT_MS };
      const minutes = SELECT_TIMEOUT_MS / 60_000;
      const decided = yield* byDefault(session, `no answer within ${minutes} minutes`);
      yield* announce(session, null, `No project was picked within ${minutes} minutes`);
      return decided;
    });

  /**
   * Picks the session's project by the rules in routing.ts, or says when to
   * look again while a question waits. A choice made earlier sticks.
   */
  const route = (
    session: SessionRow,
  ): Effect.Effect<{ projectId: string | null } | { waitUntil: number }, StepFailed, Linear> =>
    Effect.gen(function* () {
      if (session.routeRule !== null && session.routeState === null) {
        return { projectId: session.projectId };
      }
      const settings = deps.settings();
      const labels = JSON.parse(session.issueLabels ?? "[]") as string[];
      const mapped = mappedProject(settings, session.teamKey, labels);
      if (mapped !== null) {
        const detail = mapped.label === null ? mapped.team : `${mapped.team}/${mapped.label}`;
        return yield* decide(session, "mapping", detail, mapped.projectId);
      }
      if (session.routeState === "selecting") return yield* settleQuestion(session);
      const candidates = yield* listCandidates;
      const defaultProject = settings.defaultProject || null;
      if (candidates.every((candidate) => candidate.projectId === defaultProject)) {
        return yield* byDefault(session, "no other project to choose from");
      }
      const ranked = yield* suggest(session, candidates);
      const top = confidentSuggestion(ranked, settings.routingConfidence);
      if (top !== null) {
        const detail = `${top.candidate.repo?.fullName ?? top.candidate.name} at ${top.confidence.toFixed(2)}`;
        return yield* decide(session, "suggestion", detail, top.candidate.projectId);
      }
      return yield* ask(session, selectOptions(candidates, ranked, defaultProject));
    });

  return route;
}
