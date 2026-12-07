/**
 * The start lane's routing step: which bb project a new session's thread
 * starts in, by the rules in routing.ts, recorded on the session row. Routing
 * is best effort: a failed project listing or suggestion query falls through
 * to the default, and only a named wait (the rate gate's, or Linear's 429)
 * reschedules the step. The rule that chose sticks: a retry or a restart
 * reuses it.
 */
import { Effect } from "effect";
import { repositorySuggestions } from "./agent-api.ts";
import type { Linear } from "./linear.ts";
import {
  type Candidate,
  candidatesFrom,
  confidentSuggestion,
  rankSuggestions,
  type RouteRule,
  suggestionCandidates,
} from "./routing.ts";
import type { SessionRow } from "./session-store.ts";
import type { SessionDeps } from "./sessions.ts";
import { mappedProject } from "./settings.ts";
import { errorText, fromLinear, type StepFailed } from "./steps.ts";

/** Where the thread starts; `decided` when this call chose it (rather than reusing a choice). */
export interface Routed {
  projectId: string | null;
  rule: RouteRule | null;
  detail: string | null;
  decided: boolean;
}

export function projectRouter(deps: SessionDeps) {
  const { store, now } = deps;

  /** Records the rule that chose the session's project. */
  const decide = (
    session: SessionRow,
    rule: RouteRule,
    detail: string,
    projectId: string | null,
  ) => {
    store.patchSession(
      session.sessionId,
      { routeRule: rule, routeDetail: detail, projectId },
      now(),
    );
    return Effect.as(
      Effect.logInfo(
        `Linear session ${session.sessionId}: project ${projectId ?? "(none)"} by ${rule} (${detail})`,
      ),
      { projectId, rule, detail, decided: true } satisfies Routed,
    );
  };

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
   * Linear's confident suggestion among the candidates' remotes, or null.
   * Only a rate-limit wait fails the step; any other failure is no suggestion.
   */
  const suggest = (session: SessionRow, issueId: string, candidates: readonly Candidate[]) =>
    Effect.gen(function* () {
      const sent = suggestionCandidates(candidates);
      if (sent.length === 0) return null;
      const answer = yield* repositorySuggestions(
        session.organizationId,
        issueId,
        session.sessionId,
        sent.map(({ repo }) => repo),
      ).pipe(Effect.result);
      if (answer._tag === "Success") {
        const top = confidentSuggestion(
          rankSuggestions(answer.success, sent),
          deps.settings().routingConfidence,
        );
        return top;
      }
      if (answer.failure._tag === "LinearRateLimited") {
        return yield* Effect.fail(
          fromLinear(answer.failure, "asking Linear for repository suggestions"),
        );
      }
      yield* Effect.logWarning(
        `Linear session ${session.sessionId}: repository suggestions failed (${answer.failure._tag}: ${answer.failure.message}); using the default`,
      );
      return null;
    });

  /** Picks the session's project by the rules in routing.ts. A choice made earlier sticks. */
  const route = (session: SessionRow): Effect.Effect<Routed, StepFailed, Linear> =>
    Effect.gen(function* () {
      // A project chosen earlier, by a rule or (before routing was recorded) by the team map.
      if (session.routeRule !== null || session.projectId !== null) {
        return {
          projectId: session.projectId,
          rule: session.routeRule,
          detail: session.routeDetail,
          decided: false,
        };
      }
      const labels = JSON.parse(session.issueLabels ?? "[]") as string[];
      const mapped = mappedProject(deps.settings(), session.teamKey, labels);
      if (mapped !== null) {
        const detail = mapped.label === null ? mapped.team : `${mapped.team}/${mapped.label}`;
        return yield* decide(session, "mapping", detail, mapped.projectId);
      }
      if (session.issueId === null) return yield* byDefault(session, "no issue to ask about");
      const top = yield* suggest(session, session.issueId, yield* listCandidates);
      if (top !== null) {
        const detail = `${top.candidate.repo?.fullName ?? top.candidate.name} at ${top.confidence.toFixed(2)}`;
        return yield* decide(session, "suggestion", detail, top.candidate.projectId);
      }
      return yield* byDefault(session, "no mapping and no confident suggestion");
    });

  return route;
}
