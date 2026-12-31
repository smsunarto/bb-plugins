import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { Effect } from "effect";
import { readLocalBaseMove } from "./base-move.ts";
import { errorMessage } from "../core/errors.ts";
import { repoPolicy } from "./repos.ts";
import { answerIs, PLAN_CHANGES } from "../core/ask-answer.ts";
import { FULL_SHA_RE, SUPERSEDED_ANSWER } from "../core/ship.ts";
import { askTags, isAskOn } from "./asks.ts";
import type { Ask } from "./store.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { findCaptainRepo, firstLine, readCrew } from "./crew.ts";
import { attempt, call, deadlineIn, orFail, readOnce, within, type Work } from "./effects.ts";
import { refusal, refuseWith } from "./output.ts";
import type { Captain } from "./registry.ts";
import { reportTexts } from "./report-files.ts";
import { crewState } from "./status.ts";
import {
  briefRemoteSaysDirectShip,
  isSafeRef,
  isLocalReview,
  parseBriefTargetBranch,
  readRepoLines,
  sameRepo,
} from "../core/brief.ts";
import {
  readTaskCrewInfo,
  isProjectDeleted,
  resolveTaskRepo,
  type ShipPrepared,
  type ShipClassification,
} from "./ship-data.ts";
import { type ShipRepoInfo, parseRepoFromPrUrl } from "./forge.ts";
import type { Finding, Round } from "./store/rounds.ts";
import type { TasksTask } from "./tasks-client.ts";

export type SaveDeps = Pick<
  CommandDeps,
  "store" | "ship" | "bb" | "drive" | "registry" | "now" | "wakeCheck"
>;
type Deps = SaveDeps & Pick<CommandDeps, "files" | "issues" | "tasks">;
const FIX = "check bb captain round show and the task's branch, then retry";
const stop = (reason: string) => refusal(reason, FIX);
/** `stop` for the plain checks below; `orFail` makes their throw the failure of the round step. */
const fail = (reason: string): never => refuseWith(reason, FIX);
function commit(value: string | null, label: string) {
  if (!value || !FULL_SHA_RE.test(value)) return fail("missing or unpushed " + label);
  return value.toLowerCase();
}

const checkReviewerHost = Effect.fnUntraced(function* (deps: Deps, round: Round) {
  const hostId = yield* Effect.gen(function* () {
    const { environmentId } = yield* call((signal) =>
      deps.bb.sdk.threads.get({ threadId: round.reviewerThreadId, signal }),
    );
    if (!environmentId) return null;
    return (yield* call((signal) => deps.bb.sdk.environments.get({ environmentId, signal })))
      .hostId;
  }).pipe(within(10_000));
  if (hostId === null || hostId !== round.hostId)
    return yield* stop("Remote: none requires the Review checkout to run on the server host");
});

const localCheckout = Effect.fnUntraced(function* (
  deps: Deps,
  projectId: string,
  hostId: string | null,
) {
  const [{ primaryHostId }, p] = yield* Effect.all(
    [call(() => deps.bb.sdk.system.config()), call(() => deps.bb.sdk.projects.get({ projectId }))],
    { concurrency: "unbounded" },
  );
  if (!hostId || hostId !== primaryHostId)
    return yield* stop("Remote: none requires the Review checkout to run on the server host");
  const source = p.sources?.find((s) => s.hostId === primaryHostId);
  if (!source?.path) return yield* stop("Remote: none requires a checkout on the server host");
  return {
    repo: "local:" + projectId + ":" + source.path,
    path: source.path,
    hostId: source.hostId,
  };
});

/** `dispatch --again`, and the user's answer that lets a final round move to another repo. */
type Move = { again?: boolean; afterAsk?: string };

/** The number of `Repo:` lines in the Drive file of a Captain's project, and what else it says. */
function repoRules(deps: Pick<Deps, "drive" | "registry">, captain: Captain, bbProjectId: string) {
  const project = captain.repos.find((r) => r.bbProjectId === bbProjectId);
  const file = project && repoPolicy(deps.drive, deps.registry.driveDir(captain.threadId), project);
  const { body: policy, driveFile } = file ?? { body: null, driveFile: "" };
  const { repos, unreadable } = readRepoLines(policy);
  return { bbProjectId, policy, driveFile, lines: repos.length + unreadable.length };
}

/** Whether a project's worktrees may be of another repo than a task's. */
export const holdsSeveralRepos = (...args: Parameters<typeof repoRules>) =>
  repoRules(...args).lines > 1;

/** The repo of a task, or a refusal. Only Review and shipping on GitHub need the file to name one. */
export function checkTaskRepo(
  deps: Deps,
  captain: Captain,
  bbProjectId: string,
  task: TasksTask,
  round: Round | null,
  { again, afterAsk }: Move,
  required = false,
) {
  const rules = repoRules(deps, captain, bbProjectId);
  if (afterAsk) rescopeReason(deps, task, round, { reason: "", afterAsk }, true);
  if (rules.lines === 0 && !required) return { repo: "", moved: false };
  return resolveTaskRepo({ ...rules, task, round, again, approved: !!afterAsk });
}

const localScope = Effect.fnUntraced(function* (
  deps: Deps,
  projectId: string,
  branch: string,
  target: string | null,
  hostId: string | null,
) {
  const checkout = yield* localCheckout(deps, projectId, hostId);
  const baseRef =
    target ??
    (yield* call(() => deps.bb.sdk.projects.branches({ projectId, hostId: checkout.hostId })))
      .defaultWorktreeBaseBranch;
  if (!baseRef || !isSafeRef(baseRef)) return yield* stop("missing local review baseline");
  const rev = (ref: string) =>
    call((signal) =>
      promisify(execFile)(
        "git",
        ["rev-parse", "--quiet", "--verify", "--end-of-options", ref + "^{commit}"],
        { cwd: checkout.path, timeout: 10000, signal },
      ),
    ).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.catch((error) => {
        // --quiet returns 1 for an unresolved revision. Never fall back on operational errors.
        if ("code" in error && error.code === 1) return Effect.succeed(null);
        return stop("cannot resolve local review ref " + ref);
      }),
    );
  const base =
    FULL_SHA_RE.test(baseRef) || /^refs\/(heads|remotes|tags)\//u.test(baseRef)
      ? yield* rev(baseRef)
      : ((yield* rev("refs/heads/" + baseRef)) ?? (yield* rev("refs/remotes/" + baseRef)));
  const { repo, path } = checkout;
  const scope = {
    repo,
    targetRepo: repo,
    branch,
    baseRef,
    baseSha: commit(base, baseRef),
    currentSha: commit(yield* rev("refs/heads/" + branch), branch),
  };
  return {
    scope,
    readBaseMove: (from: string) =>
      call((signal) =>
        readLocalBaseMove(path, { from, to: scope.baseSha, head: scope.currentSha }, signal),
      ).pipe(within(20_000)),
  };
});
/** The one read of `key`, held in `reads` from the first time it is asked for. */
function shared<A>(reads: Map<string, Work<A>>, key: string, read: Work<A>): Work<A> {
  const known = reads.get(key) ?? readOnce(read);
  reads.set(key, known);
  return known;
}

// One cache per tell batch. Never reuse its observations for a verdict race check.
export function scopeReads(deps: Deps, captain: Captain) {
  const crew = readOnce(readCrew(deps, captain.threadId));
  const repos = new Map<string, Work<ShipRepoInfo>>();
  const bases = new Map<string, Work<string | null>>();
  return {
    crew,
    implementBase: Effect.fnUntraced(function* (task: TasksTask) {
      return (yield* readTaskCrewInfo(deps, captain.threadId, task.id, yield* crew))
        .implementBaseBranch;
    }),
    repo: (name: string) =>
      shared(
        repos,
        name,
        call((signal) => deps.ship.provider.readRepoInfo(name, signal)),
      ),
    base: (name: string, ref: string) =>
      shared(
        bases,
        name + "@" + ref,
        call((signal) => deps.ship.provider.readBranchHead(name, ref, signal)),
      ),
  };
}
type ScopeReads = { reads?: ReturnType<typeof scopeReads> };
function checkBaseline(task: TasksTask, baseline: string | null | undefined) {
  const target = parseBriefTargetBranch(task.description);
  if (baseline && target && baseline !== target)
    refuseWith("baseline disagrees with target", "update the brief's Target branch: first");
}

const resolveScope = Effect.fnUntraced(function* (
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  branch: string,
  baseline: string | null,
  hostId: string | null,
  bbProjectId: string | null,
  saved: Round | null,
  { reads = scopeReads(deps, captain), ...move }: Move & ScopeReads = {},
) {
  const project =
    bbProjectId !== null
      ? captain.repos.find((r) => r.bbProjectId === bbProjectId)
      : findCaptainRepo(captain, task.key, task.projectId);
  if (!project || !isSafeRef(branch))
    return yield* stop("missing project or invalid review branch");
  const briefTarget = parseBriefTargetBranch(task.description);

  const { bbProjectId: id } = project;
  const local = isLocalReview(task);
  const { repo, moved } = checkTaskRepo(deps, captain, id, task, saved, move, !local);
  // On another repo, the old round's baseline and Implement's base say nothing.
  const target =
    briefTarget ??
    baseline ??
    (moved ? null : (saved?.standaloneBaseline ?? (yield* reads.implementBase(task))));
  if (target && !isSafeRef(target)) return yield* stop("invalid review baseline");
  if (local)
    return {
      ...(yield* localScope(deps, id, branch, target, hostId)),
      repoInfo: undefined,
      moved,
    };
  const provider = deps.ship.provider;
  const deadline = yield* deadlineIn(20_000);
  const info = yield* deadline(reads.repo(repo));
  if (info.nameWithOwner.toLowerCase() !== repo.toLowerCase())
    return yield* stop("mismatched repo");
  const baseRef = target ?? info.defaultBranch;
  if (!baseRef) return yield* stop("missing target branch");
  const targetRepo = info.isFork && info.parent ? info.parent : repo;
  const baseSha = commit(yield* deadline(reads.base(targetRepo, baseRef)), baseRef);
  const head = yield* deadline(call((signal) => provider.readBranchHead(repo, branch, signal)));
  if (head === null)
    return yield* refusal(`missing or unpushed ${branch} on ${repo}`, `push ${branch} to ${repo}`);
  const currentSha = commit(head, branch);
  return {
    projectId: project.bbProjectId,
    repoInfo: info,
    moved,
    scope: { repo, targetRepo, branch, baseRef, baseSha, currentSha },
    readBaseMove: (from: string) =>
      call((signal) =>
        provider.readBaseMove(targetRepo, { from, to: baseSha, head: currentSha }, signal),
      ).pipe(within(30_000)),
  };
});

export function roundSeed(deps: Pick<Deps, "files">, round: Round) {
  const reportLine = `Final: <N> findings at ${round.currentSha} on ${round.baseSha}`;
  const fullDiff = "git diff " + round.baseSha + "..." + round.currentSha;
  const acrossBases = round.priorSha !== null && round.priorBase !== round.baseSha;
  const diff =
    round.priorSha === null
      ? fullDiff
      : acrossBases
        ? "git range-diff " +
          round.priorBase +
          ".." +
          round.priorSha +
          " " +
          round.baseSha +
          ".." +
          round.currentSha
        : "git diff " + round.priorSha + ".." + round.currentSha;
  return deps.files.read("round", {
    scope: JSON.stringify({
      round: round.round,
      repo: round.repo,
      branch: round.branch,
      baseRef: round.baseRef,
      baseSha: round.baseSha,
      prior: round.priorSha,
      current: round.currentSha,
      diff,
      fullDiff: acrossBases ? fullDiff : undefined,
      baseDiff:
        acrossBases && round.priorSha === round.currentSha
          ? "git diff " + round.priorBase + ".." + round.baseSha
          : undefined,
      findingIds: round.findings.map((f) => f.id),
      open: round.findings.filter((f) => !Object.hasOwn(round.dispositions, f.id)),
      acceptedDecisions: round.acceptedDecisions,
      fixtureRefs: round.fixtureRefs,
      finalRound: round.finalRound,
      reportLine,
    }),
  });
}

/**
 * Save a round, and with it close every Captain's open ship question on the task in another repo.
 * The background check, woken here, tells those Captains.
 */
export function saveRound(deps: SaveDeps, round: Round, now: number): Round {
  const { store } = deps;
  const { bbProjectId, targetRepo: repo } = round;
  const captain = deps.registry.get(round.captainId);
  const several = !!captain && !!bbProjectId && holdsSeveralRepos(deps, captain, bbProjectId);
  const isHere = isAskOn(repo.startsWith("local:") ? null : { repo, several });
  const closed: Ask[] = [];
  const saved = store.transaction(() => {
    for (const ask of store.openAsksOnTask(round.taskId))
      if (ask.kind === "ship" && !isHere(ask))
        if (store.answerAsk(ask.id, SUPERSEDED_ANSWER, "captain", now)) closed.push(ask);
    return store.saveRound(round, now);
  });
  for (const ask of closed) {
    deps.ship.evict(ask.id);
    deps.bb.rpc.experimental_invalidate(askTags(ask.captainId, ask));
  }
  if (closed.length > 0) deps.wakeCheck();
  return saved;
}
export function attachReviewer(deps: SaveDeps, round: Round, id: string) {
  if (round.reviewerThreadId === id) return round;
  // A replacement keeps the floor, so what the replaced Review found stays to be recorded.
  const replaces = round.reviewerThreadId !== "";
  return saveRound(
    deps,
    {
      ...round,
      reviewerThreadId: id,
      reportFloor: replaces
        ? round.reportFloor
        : (deps.store.reportsAfter(round.captainId, round.taskId, 0).at(-1)?.id ?? 0),
      sourceReportToken: null,
      sourceReportCommentId: null,
      checkEvidence: [],
    },
    deps.now(),
  );
}
export function recoverReviewer(
  deps: SaveDeps,
  captainId: string,
  taskId: string,
  failed: string,
  replacement: string,
) {
  const round = deps.store.reviewRound(captainId, taskId);
  if (round?.reviewerThreadId === failed) attachReviewer(deps, round, replacement);
}
export const dispatchRound = Effect.fnUntraced(function* (
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  branch: string,
  baseline: string | null,
  fixtures: readonly string[],
  hostId: string | null,
  restart?: string,
  projectId?: string,
  move: Move = {},
) {
  const old = deps.store.reviewRound(captain.threadId, task.id);
  const bbProjectId = yield* roundProject(deps, captain, task, old, projectId);
  if (restart) {
    if (!old || old.reviewerThreadId !== restart)
      return yield* stop("missing round or superseded reviewer");
    if (isLocalReview(task) && old.hostId !== hostId)
      return yield* stop("Remote: none requires the Review checkout to run on the server host");
    return { ...old, hostId, bbProjectId };
  }
  checkBaseline(task, baseline);
  const { scope, moved } = yield* resolveScope(
    deps,
    captain,
    task,
    branch,
    baseline,
    hostId,
    bbProjectId,
    old,
    move,
  );
  // On another repo nothing of the old round counts but its number.
  if (old && !moved) {
    if (old.finalRound) return yield* refusal("final round cannot advance", "bb captain ask");
    checkBase(old, scope, task.key);
    if (old.currentSha !== scope.currentSha || old.branch !== branch)
      return yield* stop("review head changed, use round rescope or tell");
    return { ...old, hostId, bbProjectId };
  }
  const reason = old && `moved from ${old.repo}`;
  const fresh = {
    ...scope,
    bbProjectId,
    hostId,
    captainId: captain.threadId,
    taskId: task.id,
    round: (old?.round ?? 0) + 1,
    version: old?.version ?? 0,
    priorSha: null,
    priorBase: null,
    reviewerThreadId: "",
    sourceReportCommentId: null,
    sourceReportToken: null,
    reportFloor: deps.store.reportsAfter(captain.threadId, task.id, 0).at(-1)?.id ?? 0,
    findings: [],
    dispositions: {},
    acceptedDecisions: [],
    fixtureRefs: [...fixtures],
    checkEvidence: [],
    finalRound: false,
    rescopeReason: reason && rescopeReason(deps, task, old, { ...move, reason }),
    // Kept, so that a recheck does not go back to the base of the old repo.
    standaloneBaseline: baseline ?? (moved ? scope.baseRef : null),
    updatedAt: deps.now(),
  };
  // Saved before the thread starts: that uses up the user's answer.
  return old?.finalRound ? saveRound(deps, fresh, deps.now()) : fresh;
}, orFail);
type ResolvedScope = Effect.Success<ReturnType<typeof resolveScope>>;
type Scope = ResolvedScope["scope"];
const recheckCommand = (key: string) =>
  "bb captain tell " + key + " --role Review --message recheck";
const freshDecision = (key: string) =>
  "bb captain ask --task " + key + " with a fresh Fix & check decision";
const freshApproval = (key: string) =>
  freshDecision(key) +
  ", or --after-ask <id> of its ship ask answered Request changes at the round's head";
const refuseReported = (key: string): never =>
  refuseWith(
    "Review already reported on this head and base",
    "record its result with bb captain verdict " + key + " review <passed|findings>",
  );
const refuseMovedBase = (key: string): never =>
  refuseWith(
    "base changed without rescope",
    "bb captain round rescope " + key + " --reason <why>, then " + recheckCommand(key),
  );
function checkBase(round: Round, s: Scope, key: string) {
  if (!sameRepo(round.repo, s.repo) || !sameRepo(round.targetRepo, s.targetRepo))
    fail("mismatched repo");
  if (round.finalRound && round.baseRef !== s.baseRef)
    refuseWith("final round cannot advance: the base ref changed", freshApproval(key));
  if (round.baseRef !== s.baseRef || round.baseSha !== s.baseSha) refuseMovedBase(key);
}
/** The first line of a Review report. Only its count is required to record what it found. */
const REVIEW_LINE_RE =
  /^Final:\s+(\d+)\s+findings?\b(?:\s+at\s+`?([0-9a-f]{40})\b`?\s+on\s+`?([0-9a-f]{40})\b)?/iu;
/** How many findings a report counts, or null when its first line has no number. */
function countOf(line: string) {
  const count = REVIEW_LINE_RE.exec(line)?.[1];
  return count === undefined ? null : Number(count);
}
type Report = ReturnType<Deps["store"]["reportsAfter"]>[number];

const isReviewer = (deps: Pick<Deps, "store">, round: Round, threadId: string) =>
  threadId === round.reviewerThreadId || deps.store.crewRole(threadId)?.role === "review";

/** What Review has reported on the task since the round was last sent, oldest first. */
const newReports = (deps: Pick<Deps, "store">, round: Round): Report[] =>
  deps.store
    .reportsAfter(round.captainId, round.taskId, round.reportFloor)
    .filter(({ threadId }) => isReviewer(deps, round, threadId));

const floorAfter = (round: Round, reports: readonly Report[]) =>
  reports.at(-1)?.id ?? round.reportFloor;
const latestOf = (round: Round, reports: readonly Report[]) =>
  reports.findLast(({ threadId }) => threadId === round.reviewerThreadId);

/** Whether a report says it judged exactly this head on exactly this base. */
function covers(round: Round, report: Report | undefined) {
  const [, , head, base] = REVIEW_LINE_RE.exec(report?.firstLine ?? "") ?? [];
  return head?.toLowerCase() === round.currentSha && base?.toLowerCase() === round.baseSha;
}

/** Whether one save did nothing but settle Review reports that had no disposition yet. */
function onlySettles(deps: Pick<Deps, "store">, earlier: Round, later: Round) {
  const entries = Object.entries(later.dispositions);
  const isOld = ([id]: [string, unknown]) => Object.hasOwn(earlier.dispositions, id);
  const { version, updatedAt } = earlier;
  const dispositions = Object.fromEntries(entries.filter(isOld));
  if (!isDeepStrictEqual(earlier, { ...later, version, updatedAt, dispositions })) return false;
  return entries
    .filter((entry) => !isOld(entry))
    .every(([token]) => {
      const report = deps.store.landedReport(later.captainId, later.taskId, token);
      return !!report && isReviewer(deps, later, report.threadId);
    });
}

/**
 * Whether the user's answer still covers the round: every settled report was on the task before
 * the question was opened, and since the answer nothing was saved but settling.
 */
function answerHolds(deps: Pick<Deps, "store">, round: Round, askedAt: number, answeredAt: number) {
  const { captainId, taskId, dispositions } = round;
  const landedAt = (id: string) => deps.store.landedReport(captainId, taskId, id)?.landedAt;
  if (Object.keys(dispositions).some((id) => (landedAt(id) ?? -Infinity) >= askedAt)) return false;
  const history = deps.store.roundHistory(captainId, taskId);
  const seen = history.findIndex(({ updatedAt }) => updatedAt < answeredAt);
  return (
    seen >= 0 &&
    history.slice(0, seen).every((later, i) => onlySettles(deps, history[i + 1]!, later))
  );
}

type Rescope = { baseline: string | undefined; reason: string; afterAsk: string | undefined };

/**
 * Whether the answer itself asks for another round: `Fix & check`, or Request changes with its
 * words on the ship ask for the head this round reviewed.
 */
const asksForRound = (round: Round, ask: Ask) =>
  ask.kind === "ship"
    ? answerIs(ask.answer, PLAN_CHANGES) && ask.feedback !== null && ask.head === round.currentSha
    : ask.kind === "decision" && ask.answer === "Fix & check";

function rescopeReason(
  deps: Deps,
  task: TasksTask,
  round: Round | null,
  { reason, afterAsk }: { reason: string; afterAsk?: string | undefined },
  /** To another repo, which only the decision that asks about it allows. */
  moves = false,
) {
  if (afterAsk === undefined) return reason;
  if (!round?.finalRound) return fail("--after-ask requires a final round");
  const ask = deps.store.ask(afterAsk);
  if (
    !ask ||
    ask.captainId !== round.captainId ||
    ask.issueId !== task.id ||
    ask.answeredBy !== "user" ||
    ask.dismissedAt !== null ||
    !asksForRound(round, ask) ||
    (moves && ask.kind === "ship") ||
    ask.answeredAt === null ||
    !answerHolds(deps, round, ask.askedAt, ask.answeredAt)
  )
    refuseWith("invalid final round approval", (moves ? freshDecision : freshApproval)(task.key));
  return `After ${afterAsk}: ${reason}`;
}

function priorRange(round: Round, reports: readonly Report[]) {
  if (reports.some((report) => covers(round, report)))
    return { priorSha: round.currentSha, priorBase: round.baseSha };
  return { priorSha: round.priorSha, priorBase: round.priorBase };
}

function sameScope(round: Round, scope: Scope) {
  return (
    round.currentSha === scope.currentSha &&
    round.baseRef === scope.baseRef &&
    round.baseSha === scope.baseSha
  );
}

/** Whether Review was sent this round and is still at work on it, with no report yet. */
const isReviewing = Effect.fnUntraced(function* (
  deps: Deps,
  round: Round,
  reads: ReturnType<typeof scopeReads>,
) {
  const { captainId, taskId, reviewerThreadId } = round;
  const last = deps.store.latestReviewReport(captainId, taskId, reviewerThreadId);
  const due = deps.store.crewRole(reviewerThreadId)?.reportDueSince ?? null;
  if (last && (due === null || last.createdAt >= due)) return false;
  const member = (yield* reads.crew).find(({ thread }) => thread.id === reviewerThreadId);
  return !!member && ["working", "waiting", "blocked"].includes(crewState(member, deps.now()));
});

const BAD_MOVE = {
  rewritten: "the base was rewritten",
  conflict: "the head conflicts with the new base",
} as const;

/** The same final round, sent again while no report counts for it. */
function resendFinalRound(
  task: TasksTask,
  round: Round,
  reports: readonly Report[],
  moved: boolean,
): Round {
  if (covers(round, latestOf(round, reports))) (moved ? refuseMovedBase : refuseReported)(task.key);
  const reportFloor = floorAfter(round, reports);
  return reportFloor === round.reportFloor ? round : { ...round, reportFloor };
}

/**
 * What a final round may do without the user: be sent again unchanged while no report counts for
 * it, or, with a rescope reason, recheck the same head on a base that only moved forward.
 */
const advanceFinalRound = Effect.fnUntraced(function* (
  deps: Deps,
  task: TasksTask,
  round: Round,
  { scope, readBaseMove }: ResolvedScope,
  reports: readonly Report[],
  reason: string | null,
  reads: ReturnType<typeof scopeReads>,
) {
  const refuse = (why: string, fix = freshApproval(task.key)) =>
    refusal("final round cannot advance: " + why, fix);
  if (scope.currentSha !== round.currentSha) return yield* refuse("the review head changed");
  if (scope.baseRef !== round.baseRef) return yield* refuse("the base ref changed");
  const moved = scope.baseSha !== round.baseSha;
  if (!reason) return resendFinalRound(task, round, reports, moved);
  if (hasFinalRegression(round)) return yield* refuse("serious new regression in final round");
  if (!moved) {
    if (reports.some((report) => covers(round, report))) refuseReported(task.key);
    if (round.rescopeReason === null) return yield* refuse("the base has not moved");
    return round;
  }
  const retry = "bb captain round rescope " + task.key + " --reason <why>";
  if (yield* isReviewing(deps, round, reads))
    return yield* refuse("Review is still working on it", "wait for its report, then run " + retry);
  const move = yield* readBaseMove(round.baseSha).pipe(
    Effect.catch((error) =>
      refuse(
        "could not check the new base (" + errorMessage(error) + ")",
        "retry " + retry + "; if it keeps failing, " + freshApproval(task.key),
      ),
    ),
  );
  if (move !== "clean") return yield* refuse(BAD_MOVE[move]);
  return {
    ...round,
    ...scope,
    round: round.round + 1,
    ...priorRange(round, reports),
    checkEvidence: [],
    sourceReportToken: null,
    sourceReportCommentId: null,
    reportFloor: floorAfter(round, reports),
    rescopeReason: reason,
  };
});

/** Plan a recheck without committing it. A failed send leaves the last delivered scope intact. */
export const advanceRound = Effect.fnUntraced(function* (
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  round: Round,
  rescope?: Rescope,
  final = false,
  reads = scopeReads(deps, captain),
) {
  const reason = rescope ? rescopeReason(deps, task, round, rescope) : null;
  if (rescope?.baseline !== undefined) checkBaseline(task, rescope.baseline);
  const standaloneBaseline = rescope?.baseline ?? round.standaloneBaseline;
  if (isLocalReview(task)) yield* checkReviewerHost(deps, round);
  const resolved = yield* resolveScope(
    deps,
    captain,
    task,
    round.branch,
    standaloneBaseline,
    round.hostId,
    round.bbProjectId,
    round,
    { reads },
  );
  const { scope } = resolved;
  if (!sameRepo(scope.repo, round.repo) || !sameRepo(scope.targetRepo, round.targetRepo))
    return yield* stop("mismatched repo");
  const reports = newReports(deps, round);
  // An explicit approval starts a new review even if the head and base stayed put.
  const approved = rescope?.afterAsk !== undefined;
  const staysFinal = round.finalRound && !approved;
  if (!staysFinal && !reason) checkBase(round, scope, task.key);
  yield* requireRecorded(deps, task.key, round, reports);
  if (staysFinal)
    return yield* advanceFinalRound(deps, task, round, resolved, reports, reason, reads);
  if (!approved && sameScope(round, scope) && (reason || reports.length === 0)) {
    if (reports.some((report) => covers(round, report))) refuseReported(task.key);
    return final ? { ...round, finalRound: true } : round;
  }
  return {
    ...round,
    ...scope,
    finalRound: final,
    round: round.round + 1,
    standaloneBaseline,
    ...priorRange(round, reports),
    checkEvidence: [],
    sourceReportToken: null,
    sourceReportCommentId: null,
    reportFloor: floorAfter(round, reports),
    rescopeReason: reason,
  };
}, orFail);

function checkTarget(
  round: Round,
  task: TasksTask,
  target: Extract<ShipClassification, { ok: true }>,
) {
  if (
    target.repo.toLowerCase() !== round.targetRepo.toLowerCase() ||
    target.targetBranch !== round.baseRef
  )
    fail("mismatched repo or target branch");
  if (briefRemoteSaysDirectShip(task.description)) {
    if (target.path !== "direct" || target.crewBranch !== round.branch)
      fail("expected pushed direct ship crew branch");
  } else if (
    target.path !== "pr" ||
    target.pr.headSha?.toLowerCase() !== round.currentSha ||
    parseRepoFromPrUrl(target.pr.url)?.repo.toLowerCase() !== round.targetRepo.toLowerCase()
  )
    fail("missing or moved PR head or mismatched repo");
}

const serious = (f: Finding) => f.blocker || /^(critical|high|serious|p[01])$/iu.test(f.severity);
const isNew = (round: Round, f: Finding) => (f.reopened ?? f.introduced) === round.round;

/** Whether a first line alone shows that a report holds nothing to record. */
const holdsNothing = (line: string) => !line.startsWith("Final:") || countOf(line) === 0;

type Unrecorded = { token: string; reason: string; fix: (settle: string) => string };

/**
 * What is missing while fewer findings of this round stand in a report by ID than it counts, so
 * what one report found never answers for another. What the text says about a finding is not
 * judged here: the Captain records it, or settles the report by its token.
 */
function unrecorded(
  round: Round,
  token: string,
  text: string,
  update: string,
): Omit<Unrecorded, "token"> | null {
  const line = firstLine(text);
  if (holdsNothing(line)) return null;
  const count = countOf(line);
  if (count === null)
    return {
      reason: `cannot tell how many findings Review report ${token} holds`,
      fix: (settle) =>
        `read it with bb captain report show ${token}, record each finding, then ${settle}`,
    };
  const named = new Set<string>(text.match(/\bF[0-9]+\b/gu));
  const recorded = round.findings.filter((f) => isNew(round, f) && named.has(f.id)).length;
  const known = new Set(round.findings.map((f) => f.id));
  const unknown = [...named].filter((id) => !known.has(id));
  if (recorded >= count && !unknown.length) return null;
  return {
    reason:
      `record all reported finding IDs first: Review report ${token} counts ${count}, this round has ${recorded} by the IDs it names` +
      (unknown.length ? ", and does not know " + unknown.join(", ") : ""),
    fix: (settle) =>
      `${update} '{"findings":[...]}' with each new or reopened finding; if all are recorded and it gives one no ID, ${settle}`,
  };
}

/** Refuse once for all reports that still hold something to record. */
const requireRecorded = Effect.fnUntraced(function* (
  deps: Deps,
  key: string,
  round: Round,
  reports: readonly Report[],
) {
  const readText = reportTexts(deps, round.captainId, round.taskId);
  const update = `bb captain round update ${key} --head ${round.currentSha} --data`;
  const missing: Unrecorded[] = [];
  for (const report of reports) {
    const token = report.token ?? "";
    // A settled report stays settled even when nobody can read it any more.
    if (Object.hasOwn(round.dispositions, token)) continue;
    if (report.firstLine !== null && holdsNothing(report.firstLine)) continue;
    const found = yield* readText(report).pipe(
      Effect.match({
        onSuccess: (text) => unrecorded(round, token, text, update),
        onFailure: (error) => ({
          reason: `cannot read Review report ${token} (${errorMessage(error)})`,
          fix: (settle: string) =>
            "retry; if it stays unreadable, record the findings you know of, then " + settle,
        }),
      }),
    );
    if (found) missing.push({ token, ...found });
  }
  const [first, ...more] = missing;
  if (!first) return;
  const tokens = missing.map(({ token }) => `"${token}":"<what it holds>"`).join(",");
  const settle =
    `settle ${more.length ? "those together, and only those," : "it"} with ${update} '{"dispositions":{${tokens}}}'` +
    (round.finalRound ? "; a serious new finding then needs bb captain ask" : "");
  return yield* refusal(
    missing.map(({ reason }) => reason).join("; "),
    more.length
      ? `read each with bb captain report show <token> and record its new or reopened findings with ${update} '{"findings":[...]}'; if some have no count, stay unreadable or give a finding no ID, ${settle}`
      : first.fix(settle),
  );
});
const hasFinalRegression = (round: Round) =>
  round.finalRound && round.findings.some((f) => isNew(round, f) && serious(f));
function requirePassEvidence(round: Round) {
  if (hasFinalRegression(round))
    refuseWith("serious new regression in final round", "bb captain ask");
  const open = round.findings.filter((f) => f.blocker && !Object.hasOwn(round.dispositions, f.id));
  if (open.length) fail("unresolved blockers: " + open.map((f) => f.id).join(", "));
  if (!round.checkEvidence.length) fail("missing Captain check evidence");
}
const stagePromotion = Effect.fnUntraced(function* (
  deps: Deps,
  saved: Round,
  scope: Scope,
  remoteProjectId?: string,
) {
  if (!remoteProjectId || !saved.repo.startsWith("local:")) return saved;
  const checkout = yield* localCheckout(deps, remoteProjectId, saved.hostId);
  if (saved.repo !== checkout.repo || saved.targetRepo !== checkout.repo)
    return yield* stop("mismatched repo");
  // Keep the reviewed refs and commits for comparison with the remote and PR.
  return { ...saved, repo: scope.repo, targetRepo: scope.targetRepo };
});

/** Validate before any ship preparation. The returned commit callback rechecks the
 * captured target and saves the citation only if both observed versions still match. */
export const verifyRound = Effect.fnUntraced(function* (
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  head: string | null,
  passed: boolean,
  token?: string,
) {
  const saved = deps.store.reviewRound(captain.threadId, task.id);
  if (!saved) return yield* stop("missing review round");
  if (isLocalReview(task)) yield* checkReviewerHost(deps, saved);
  const { scope, repoInfo, projectId } = yield* resolveScope(
    deps,
    captain,
    task,
    saved.branch,
    saved.standaloneBaseline,
    saved.hostId,
    saved.bbProjectId,
    saved,
  );
  const round = yield* stagePromotion(deps, saved, scope, passed ? projectId : undefined);
  const promoting = round.repo !== saved.repo;
  checkBase(round, scope, task.key);
  if (head !== round.currentSha || head !== scope.currentSha)
    return yield* stop("review head moved");
  const role = deps.store.crewRole(round.reviewerThreadId);
  if (role?.role !== "review" || role.captainId !== captain.threadId)
    return yield* stop("wrong Review thread");
  const reports = newReports(deps, round);
  const report = latestOf(round, reports);
  const citation = token ?? round.sourceReportToken;
  if (
    !report?.token ||
    !report.commentId ||
    citation !== report.token ||
    !report.firstLine?.startsWith("Final:")
  )
    return yield* stop("stale or mismatched report for Review thread " + round.reviewerThreadId);
  if (!covers(round, report))
    return yield* refusal(
      `Review report does not name head ${round.currentSha} on base ${round.baseSha}`,
      recheckCommand(task.key),
    );
  yield* requireRecorded(deps, task.key, round, reports);

  if (passed) requirePassEvidence(round);
  const classified = repoInfo
    ? yield* deps.ship.verifyTarget(deps, captain, task, head, repoInfo, projectId)
    : undefined;
  if (classified) checkTarget(round, task, classified);
  return {
    classified,
    commit: Effect.fnUntraced(function* (
      ship?: { prepared: Extract<ShipPrepared, { ok: true }> | null } | null,
    ) {
      if ((ship || promoting) && classified) {
        if (ship?.prepared?.summary.headMoved) return yield* stop("review head moved");
        yield* verifyLiveTips(deps, task, round, classified);
      }
      if (
        deps.store.reviewRound(captain.threadId, task.id)?.version !== round.version ||
        newReports(deps, round).at(-1)?.id !== reports.at(-1)?.id
      )
        return yield* stop("round or report changed");
      if (promoting || round.sourceReportToken !== report.token)
        saveRound(
          deps,
          { ...round, sourceReportToken: report.token!, sourceReportCommentId: report.commentId },
          deps.now(),
        );
    }),
  };
}, orFail);
const verifyLiveTips = Effect.fnUntraced(function* (
  deps: Deps,
  task: TasksTask,
  round: Round,
  target: Extract<ShipClassification, { ok: true }>,
) {
  const provider = deps.ship.provider;
  const [base, head, pr] = yield* Effect.all(
    [
      call((signal) => provider.readBranchHead(round.targetRepo, round.baseRef, signal)),
      call((signal) => provider.readBranchHead(round.repo, round.branch, signal)),
      target.path === "pr"
        ? call((signal) => provider.readPullRequestTip(target.repo, target.pr, signal))
        : Effect.succeed(null),
    ],
    { concurrency: "unbounded" },
  ).pipe(within(20_000));
  if (base?.toLowerCase() !== round.baseSha) return yield* attempt(() => refuseMovedBase(task.key));
  if (head?.toLowerCase() !== round.currentSha) return yield* stop("review head moved");
  if (target.path === "pr") {
    if (!pr || (pr.state !== "open" && pr.state !== "draft"))
      return yield* stop("review PR closed or missing");
    checkTarget(round, task, {
      ...target,
      pr: { ...target.pr, ...pr },
      targetBranch: pr.baseBranch,
    });
  }
});

/** The project of a round. It moves only when bb deleted the old one; the repo and head stay. */
const roundProject = Effect.fnUntraced(function* (
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  old: Round | null,
  projectId?: string,
) {
  const bbProjectId =
    projectId ??
    old?.bbProjectId ??
    findCaptainRepo(captain, task.key, task.projectId)?.bbProjectId ??
    null;
  if (
    old?.bbProjectId &&
    old.bbProjectId !== bbProjectId &&
    !(yield* isProjectDeleted(deps, old.bbProjectId))
  )
    return yield* stop("mismatched review checkout project");
  return bbProjectId;
});
