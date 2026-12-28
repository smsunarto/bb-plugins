import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readLocalBaseMove, type BaseMoveResult } from "./base-move.ts";
import { errorMessage } from "./deadline.ts";
import { repoPolicy } from "./repos.ts";
import { FULL_SHA_RE } from "../contract/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { findCaptainRepo, readCrew, memoOnce } from "./crew.ts";
import { refuseWith } from "./output.ts";
import type { Captain } from "./registry.ts";
import { readReport } from "./report-files.ts";
import {
  briefRemoteSaysDirectShip,
  isSafeRef,
  readTaskCrewInfo,
  type ShipRepoInfo,
  parseBriefRemoteLine,
  parseBriefTargetBranch,
  parseRepoLinesFromDrive,
  parseRepoFromPrUrl,
  type ShipPrepared,
  type ShipClassification,
} from "./ship-data.ts";
import type { Finding, Round } from "./store/rounds.ts";
import type { TasksTask } from "./tasks-client.ts";

type Deps = Pick<
  CommandDeps,
  "store" | "ship" | "bb" | "drive" | "registry" | "now" | "files" | "issues" | "tasks"
>;
export const isLocalReview = (task: TasksTask) =>
  /^`?none`?(?:$|[.;:]|\s*\()/iu.test(parseBriefRemoteLine(task.description) ?? "");
const fail = (reason: string): never =>
  refuseWith(reason, "check bb captain round show and the task's branch, then retry");
function commit(value: string | null, label: string) {
  if (!value || !FULL_SHA_RE.test(value)) return fail("missing or unpushed " + label);
  return value.toLowerCase();
}

async function checkReviewerHost(deps: Deps, round: Round) {
  const signal = AbortSignal.timeout(10000);
  const { environmentId } = await deps.bb.sdk.threads.get({
    threadId: round.reviewerThreadId,
    signal,
  });
  if (
    !environmentId ||
    (await deps.bb.sdk.environments.get({ environmentId, signal })).hostId !== round.hostId
  )
    fail("Remote: none requires the Review checkout to run on the server host");
}

async function localCheckout(deps: Deps, projectId: string, hostId: string | null) {
  const [{ primaryHostId }, p] = await Promise.all([
    deps.bb.sdk.system.config(),
    deps.bb.sdk.projects.get({ projectId }),
  ]);
  if (!hostId || hostId !== primaryHostId)
    return fail("Remote: none requires the Review checkout to run on the server host");
  const source = p.sources?.find((s) => s.hostId === primaryHostId);
  if (!source?.path) return fail("Remote: none requires a checkout on the server host");
  return {
    repo: "local:" + projectId + ":" + source.path,
    path: source.path,
    hostId: source.hostId,
  };
}

async function localScope(
  deps: Deps,
  projectId: string,
  branch: string,
  target: string | null,
  hostId: string | null,
) {
  const checkout = await localCheckout(deps, projectId, hostId);
  const baseRef =
    target ??
    (await deps.bb.sdk.projects.branches({ projectId, hostId: checkout.hostId }))
      .defaultWorktreeBaseBranch;
  if (!baseRef || !isSafeRef(baseRef)) return fail("missing local review baseline");
  const rev = async (ref: string) => {
    try {
      const { stdout } = await promisify(execFile)(
        "git",
        ["rev-parse", "--quiet", "--verify", "--end-of-options", ref + "^{commit}"],
        { cwd: checkout.path, timeout: 10000 },
      );
      return stdout.trim();
    } catch (error) {
      // --quiet returns 1 for an unresolved revision. Never fall back on operational errors.
      if (error instanceof Error && "code" in error && error.code === 1) return null;
      return fail("cannot resolve local review ref " + ref);
    }
  };
  const base =
    FULL_SHA_RE.test(baseRef) || /^refs\/(heads|remotes|tags)\//u.test(baseRef)
      ? await rev(baseRef)
      : ((await rev("refs/heads/" + baseRef)) ?? (await rev("refs/remotes/" + baseRef)));
  const { repo, path } = checkout;
  const scope = {
    repo,
    targetRepo: repo,
    branch,
    baseRef,
    baseSha: commit(base, baseRef),
    currentSha: commit(await rev("refs/heads/" + branch), branch),
  };
  return {
    scope,
    readBaseMove: (from: string) =>
      readLocalBaseMove(
        path,
        { from, to: scope.baseSha, head: scope.currentSha },
        AbortSignal.timeout(20000),
      ),
  };
}
// One cache per tell batch. Never reuse its observations for a verdict race check.
export function scopeReads(deps: Deps, captain: Captain) {
  const crew = memoOnce(() => readCrew(deps, captain.threadId));
  const repos = new Map<string, Promise<ShipRepoInfo>>();
  const bases = new Map<string, Promise<string | null>>();
  return {
    async implementBase(task: TasksTask) {
      return (await readTaskCrewInfo(deps, captain.threadId, task.id, await crew()))
        .implementBaseBranch;
    },
    repo(name: string, signal: AbortSignal) {
      if (!repos.has(name)) repos.set(name, deps.ship.provider.readRepoInfo(name, signal));
      return repos.get(name)!;
    },
    base(name: string, ref: string, signal: AbortSignal) {
      const key = name + "@" + ref;
      if (!bases.has(key)) bases.set(key, deps.ship.provider.readBranchHead(name, ref, signal));
      return bases.get(key)!;
    },
  };
}
function checkBaseline(task: TasksTask, baseline: string | null | undefined) {
  const target = parseBriefTargetBranch(task.description);
  if (baseline && target && baseline !== target)
    refuseWith("baseline disagrees with target", "update the brief's Target branch: first");
}

async function resolveScope(
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  branch: string,
  baseline: string | null,
  hostId: string | null,
  bbProjectId: string | null,
  reads = scopeReads(deps, captain),
) {
  const project =
    bbProjectId !== null
      ? captain.repos.find((r) => r.bbProjectId === bbProjectId)
      : findCaptainRepo(captain, task.key, task.projectId);
  if (!project || !isSafeRef(branch)) return fail("missing project or invalid review branch");
  const briefTarget = parseBriefTargetBranch(task.description);

  const target = briefTarget ?? baseline ?? (await reads.implementBase(task));
  if (target && !isSafeRef(target)) return fail("invalid review baseline");
  if (isLocalReview(task))
    return {
      ...(await localScope(deps, project.bbProjectId, branch, target, hostId)),
      repoInfo: undefined,
    };
  const dir = deps.registry.driveDir(captain.threadId);
  const { body, driveFile } = repoPolicy(deps.drive, dir, project);
  const repos = parseRepoLinesFromDrive(body);
  const repo = repos[0];
  if (repos.length !== 1 || !repo)
    return fail("expected one Repo: owner/repo in the Captain Drive " + driveFile);
  const provider = deps.ship.provider;
  const signal = AbortSignal.timeout(20000);
  const info = await reads.repo(repo, signal);
  if (info.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return fail("mismatched repo");
  const baseRef = target ?? info.defaultBranch;
  if (!baseRef) return fail("missing target branch");
  const targetRepo = info.isFork && info.parent ? info.parent : repo;
  const baseSha = commit(await reads.base(targetRepo, baseRef, signal), baseRef);
  const head = await provider.readBranchHead(repo, branch, signal);
  const currentSha = commit(head, branch);
  return {
    projectId: project.bbProjectId,
    repoInfo: info,
    scope: { repo, targetRepo, branch, baseRef, baseSha, currentSha },
    readBaseMove: (from: string) =>
      provider.readBaseMove(
        targetRepo,
        { from, to: baseSha, head: currentSha },
        AbortSignal.timeout(30000),
      ),
  };
}

export function roundSeed(deps: Pick<Deps, "files">, round: Round) {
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
    }),
  });
}
export function attachReviewer(deps: Pick<Deps, "store" | "now">, round: Round, id: string) {
  if (round.reviewerThreadId === id) return round;
  return deps.store.saveRound(
    {
      ...round,
      reviewerThreadId: id,
      reportFloor: deps.store.latestReviewReport(round.captainId, round.taskId, id)?.id ?? 0,
      sourceReportToken: null,
      sourceReportCommentId: null,
      checkEvidence: [],
    },
    deps.now(),
  );
}
export function recoverReviewer(
  deps: Pick<Deps, "store" | "now">,
  captainId: string,
  taskId: string,
  failed: string,
  replacement: string,
) {
  const round = deps.store.reviewRound(captainId, taskId);
  if (round?.reviewerThreadId === failed) attachReviewer(deps, round, replacement);
}
export async function dispatchRound(
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  branch: string,
  baseline: string | null,
  fixtures: readonly string[],
  hostId: string | null,
  restart?: string,
  projectId?: string,
): Promise<Round> {
  const old = deps.store.reviewRound(captain.threadId, task.id);
  const bbProjectId = roundProject(captain, task, old, projectId);
  if (restart) {
    if (!old || old.reviewerThreadId !== restart)
      return fail("missing round or superseded reviewer");
    if (isLocalReview(task) && old.hostId !== hostId)
      fail("Remote: none requires the Review checkout to run on the server host");
    return { ...old, hostId, bbProjectId };
  }
  if (old?.finalRound) refuseWith("final round cannot advance", "bb captain ask");
  checkBaseline(task, baseline);
  const { scope } = await resolveScope(
    deps,
    captain,
    task,
    branch,
    baseline ?? old?.standaloneBaseline ?? null,
    hostId,
    bbProjectId,
  );
  if (old) {
    checkBase(old, scope, task.key);
    if (old.currentSha !== scope.currentSha || old.branch !== branch)
      return fail("review head changed, use round rescope or tell");
    return { ...old, hostId, bbProjectId };
  }
  return {
    ...scope,
    bbProjectId,
    hostId,
    captainId: captain.threadId,
    taskId: task.id,
    round: 1,
    version: 0,
    priorSha: null,
    priorBase: null,
    reviewerThreadId: "",
    sourceReportCommentId: null,
    sourceReportToken: null,
    reportFloor: 0,
    findings: [],
    dispositions: {},
    acceptedDecisions: [],
    fixtureRefs: [...fixtures],
    checkEvidence: [],
    finalRound: false,
    rescopeReason: null,
    standaloneBaseline: baseline,
    updatedAt: deps.now(),
  };
}
type ResolvedScope = Awaited<ReturnType<typeof resolveScope>>;
type Scope = ResolvedScope["scope"];
const recheckCommand = (key: string) =>
  "bb captain tell " + key + " --role Review --message recheck";
const freshApproval = (key: string) =>
  "bb captain ask --task " + key + " with a fresh Fix & check decision";
const refuseMovedBase = (key: string): never =>
  refuseWith(
    "base changed without rescope",
    "bb captain round rescope " + key + " --reason <why>, then " + recheckCommand(key),
  );
function checkBase(round: Round, s: Scope, key: string) {
  if (round.repo !== s.repo || round.targetRepo !== s.targetRepo) fail("mismatched repo");
  if (round.finalRound && round.baseRef !== s.baseRef)
    refuseWith("final round cannot advance: the base ref changed", freshApproval(key));
  if (round.baseRef !== s.baseRef || round.baseSha !== s.baseSha) refuseMovedBase(key);
}
const FINAL_BATCH_RE = /^Final:\s+(\d+)\s+findings?\b/iu;
function hasReviewedHead(round: Round, report: ReturnType<Deps["store"]["latestReviewReport"]>) {
  return (
    report &&
    report.id > round.reportFloor &&
    report.firstLine &&
    FINAL_BATCH_RE.test(report.firstLine) &&
    report.firstLine.toLowerCase().match(/\b[0-9a-f]{40}\b/u)?.[0] === round.currentSha
  );
}

type Rescope = { baseline: string | undefined; reason: string; afterAsk: string | undefined };

function rescopeReason(deps: Deps, task: TasksTask, round: Round, { reason, afterAsk }: Rescope) {
  if (afterAsk === undefined) return reason;
  if (!round.finalRound) fail("--after-ask requires a final round");
  const ask = deps.store.ask(afterAsk);
  if (
    !ask ||
    ask.captainId !== round.captainId ||
    ask.issueId !== task.id ||
    ask.kind !== "decision" ||
    ask.answeredBy !== "user" ||
    ask.dismissedAt !== null ||
    ask.answer !== "Fix & check" ||
    ask.answeredAt === null ||
    ask.answeredAt <= round.updatedAt
  )
    refuseWith("invalid final round approval", freshApproval(task.key));
  return `After ${afterAsk}: ${reason}`;
}

function priorRange(round: Round, report: ReturnType<Deps["store"]["latestReviewReport"]>) {
  if (hasReviewedHead(round, report))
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

/**
 * The report floor of a final round whose base moved, until Review is told. No report id reaches
 * it, so a report Review was still writing about the old base cannot pass for the new one.
 */
const RECHECK_UNSENT = Number.MAX_SAFE_INTEGER;

/**
 * What a final round may do without the user: be sent again unchanged, or, with a rescope reason,
 * recheck the same head on a base that only moved forward.
 */
async function advanceFinalRound(
  deps: Deps,
  task: TasksTask,
  round: Round,
  { scope, readBaseMove }: ResolvedScope,
  report: ReturnType<Deps["store"]["latestReviewReport"]>,
  reason: string | null,
): Promise<Round> {
  const refuse = (why: string) =>
    refuseWith("final round cannot advance: " + why, freshApproval(task.key));
  const unsent = round.reportFloor === RECHECK_UNSENT;
  if (scope.currentSha !== round.currentSha) refuse("the review head changed");
  if (scope.baseRef !== round.baseRef) refuse("the base ref changed");
  if (scope.baseSha === round.baseSha) {
    if (reason && !unsent) refuse("the base has not moved");
    if (reason) return round;
    const reportFloor = report?.id ?? 0;
    if (!unsent && reportFloor !== round.reportFloor) refuse("Review already reported");
    return unsent ? { ...round, reportFloor } : round;
  }
  // What Review found in this round must not get lost, or become passable, in the next one.
  if (hasReviewedHead(round, report)) {
    if (!report?.token) return fail("unreadable Review report");
    const { body } = await readReport(deps, round.captainId, report.token);
    validateBatch(round, round.currentSha, body);
  }
  refuseFinalRegression(round);
  let move: BaseMoveResult;
  try {
    move = await readBaseMove(round.baseSha);
  } catch (error) {
    return refuseWith(
      "final round cannot advance: could not check the new base (" + errorMessage(error) + ")",
      "retry bb captain round rescope " +
        task.key +
        " --reason <why>; if it keeps failing, " +
        freshApproval(task.key),
    );
  }
  if (move === "rewritten") refuse("the base was rewritten");
  if (move === "conflict") refuse("the head conflicts with the new base");
  return {
    ...round,
    ...scope,
    round: round.round + 1,
    ...priorRange(round, report),
    checkEvidence: [],
    sourceReportToken: null,
    sourceReportCommentId: null,
    reportFloor: RECHECK_UNSENT,
    rescopeReason: reason,
  };
}

/** Plan a recheck without committing it. A failed send leaves the last delivered scope intact. */
export async function advanceRound(
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  round: Round,
  rescope?: Rescope,
  final = false,
  reads = scopeReads(deps, captain),
): Promise<Round> {
  const reason = rescope ? rescopeReason(deps, task, round, rescope) : null;
  if (rescope?.baseline !== undefined) checkBaseline(task, rescope.baseline);
  const standaloneBaseline = rescope?.baseline ?? round.standaloneBaseline;
  if (isLocalReview(task)) await checkReviewerHost(deps, round);
  const resolved = await resolveScope(
    deps,
    captain,
    task,
    round.branch,
    standaloneBaseline,
    round.hostId,
    round.bbProjectId,
    reads,
  );
  const { scope } = resolved;
  if (scope.repo !== round.repo || scope.targetRepo !== round.targetRepo) fail("mismatched repo");
  if (!reason) checkBase(round, scope, task.key);
  const report = deps.store.latestReviewReport(captain.threadId, task.id, round.reviewerThreadId);
  // An explicit approval starts a new review even if the head and base stayed put.
  const approved = rescope?.afterAsk !== undefined;
  if (round.finalRound && !approved)
    return advanceFinalRound(deps, task, round, resolved, report, reason);
  const reportFloor = report?.id ?? 0;
  if (!approved && sameScope(round, scope) && (reason || reportFloor === round.reportFloor))
    return final ? { ...round, finalRound: true } : round;
  return {
    ...round,
    ...scope,
    finalRound: final,
    round: round.round + 1,
    standaloneBaseline,
    ...priorRange(round, report),
    checkEvidence: [],
    sourceReportToken: null,
    sourceReportCommentId: null,
    reportFloor,
    rescopeReason: reason,
  };
}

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
function validateBatch(round: Round, head: string, body: string) {
  const heads = body.toLowerCase().match(/\b[0-9a-f]{40}\b/gu);
  if (heads?.[0] !== head) fail("review report head mismatch");
  const count = Number(FINAL_BATCH_RE.exec(body)?.[1]);
  if (!Number.isInteger(count)) fail("expected Final: N findings at <full SHA>");
  const ids = new Set(body.match(/\bF[0-9]+\b/gu));
  const named = round.findings.filter((f) => ids.has(f.id));
  // An older finding may be named only to confirm its fix.
  const newlyReported = named.filter(
    (f) => f.introduced === round.round || f.reopened === round.round,
  );
  if (round.finalRound && newlyReported.length < count && named.some(serious))
    refuseWith("serious finding reported again in final round", "bb captain ask");
  if (named.length !== ids.size || newlyReported.length < count)
    refuseWith(
      "record all reported finding IDs first, including reopened findings for this round",
      round.finalRound ? "bb captain ask for a serious new regression" : "bb captain round update",
    );
}
function refuseFinalRegression(round: Round) {
  if (
    round.finalRound &&
    round.findings.some((f) => (f.reopened ?? f.introduced) === round.round && serious(f))
  )
    refuseWith("serious new regression in final round", "bb captain ask");
}
function requirePassEvidence(round: Round) {
  refuseFinalRegression(round);
  const open = round.findings.filter((f) => f.blocker && !Object.hasOwn(round.dispositions, f.id));
  if (open.length) fail("unresolved blockers: " + open.map((f) => f.id).join(", "));
  if (!round.checkEvidence.length) fail("missing Captain check evidence");
}
async function stagePromotion(deps: Deps, saved: Round, scope: Scope, remoteProjectId?: string) {
  if (!remoteProjectId || !saved.repo.startsWith("local:")) return saved;
  const checkout = await localCheckout(deps, remoteProjectId, saved.hostId);
  if (saved.repo !== checkout.repo || saved.targetRepo !== checkout.repo) fail("mismatched repo");
  // Keep the reviewed refs and commits for comparison with the remote and PR.
  return { ...saved, repo: scope.repo, targetRepo: scope.targetRepo };
}

/** Validate before any ship preparation. The returned commit callback rechecks the
 * captured target and saves the citation only if both observed versions still match. */
export async function verifyRound(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  head: string | null,
  passed: boolean,
  token?: string,
) {
  const saved = deps.store.reviewRound(captain.threadId, task.id);
  if (!saved) return fail("missing review round");
  if (isLocalReview(task)) await checkReviewerHost(deps, saved);
  const { scope, repoInfo, projectId } = await resolveScope(
    deps,
    captain,
    task,
    saved.branch,
    saved.standaloneBaseline,
    saved.hostId,
    saved.bbProjectId,
  );
  const round = await stagePromotion(deps, saved, scope, passed ? projectId : undefined);
  const promoting = round.repo !== saved.repo;
  checkBase(round, scope, task.key);
  if (head !== round.currentSha || head !== scope.currentSha) return fail("review head moved");
  const role = deps.store.crewRole(round.reviewerThreadId);
  if (role?.role !== "review" || role.captainId !== captain.threadId) fail("wrong Review thread");
  if (round.reportFloor === RECHECK_UNSENT)
    refuseWith("Review has not been told about the new base", recheckCommand(task.key));
  const report = deps.store.latestReviewReport(captain.threadId, task.id, round.reviewerThreadId);
  const citation = token ?? round.sourceReportToken;
  if (
    !report?.token ||
    !report.commentId ||
    report.id <= round.reportFloor ||
    citation !== report.token ||
    !report.firstLine?.startsWith("Final:")
  )
    return fail("stale or mismatched report for Review thread " + round.reviewerThreadId);
  const { body } = await readReport(deps, captain.threadId, report.token);
  validateBatch(round, head, body);

  if (passed) requirePassEvidence(round);
  const classified = repoInfo
    ? await deps.ship.verifyTarget(deps, captain, task, head, repoInfo, projectId)
    : undefined;
  if (classified) checkTarget(round, task, classified);
  return {
    classified,
    commit: async (ship?: { prepared: Extract<ShipPrepared, { ok: true }> | null } | null) => {
      if ((ship || promoting) && classified) {
        if (ship?.prepared?.summary.headMoved) fail("review head moved");
        await verifyLiveTips(deps, task, round, classified);
      }
      if (
        deps.store.reviewRound(captain.threadId, task.id)?.version !== round.version ||
        deps.store.latestReviewReport(captain.threadId, task.id, round.reviewerThreadId)?.id !==
          report.id
      )
        fail("round or report changed");
      if (promoting || round.sourceReportToken !== report.token)
        deps.store.saveRound(
          { ...round, sourceReportToken: report.token!, sourceReportCommentId: report.commentId },
          deps.now(),
        );
    },
  };
}
async function verifyLiveTips(
  deps: Deps,
  task: TasksTask,
  round: Round,
  target: Extract<ShipClassification, { ok: true }>,
) {
  const signal = AbortSignal.timeout(20000);
  const provider = deps.ship.provider;
  const [base, head, pr] = await Promise.all([
    provider.readBranchHead(round.targetRepo, round.baseRef, signal),
    provider.readBranchHead(round.repo, round.branch, signal),
    target.path === "pr" ? provider.readPullRequest(target.repo, target.pr.number, signal) : null,
  ]);
  if (base?.toLowerCase() !== round.baseSha) refuseMovedBase(task.key);
  if (head?.toLowerCase() !== round.currentSha) fail("review head moved");
  if (target.path === "pr") {
    if (!pr || pr.number !== target.pr.number || (pr.state !== "open" && pr.state !== "draft"))
      return fail("review PR closed or missing");
    checkTarget(round, task, { ...target, pr, targetBranch: pr.baseBranch });
  }
}

function roundProject(captain: Captain, task: TasksTask, old: Round | null, projectId?: string) {
  const bbProjectId =
    projectId ??
    old?.bbProjectId ??
    findCaptainRepo(captain, task.key, task.projectId)?.bbProjectId ??
    null;
  if (old?.bbProjectId && old.bbProjectId !== bbProjectId)
    fail("mismatched review checkout project");
  return bbProjectId;
}
