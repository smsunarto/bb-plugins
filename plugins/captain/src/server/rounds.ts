import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { FULL_SHA_RE } from "../contract/ship.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { findCaptainRepo, taskPrefix } from "./crew.ts";
import { refuseWith } from "./output.ts";
import type { Captain } from "./registry.ts";
import { readReport } from "./report-files.ts";
import {
  briefRemoteSaysDirectShip,
  isSafeRef,
  parseBriefRemoteLine,
  parseBriefTargetBranch,
  parseRepoLinesFromDrive,
  parseRepoFromPrUrl,
  type ShipPrepared,
  type ShipClassification,
} from "./ship-data.ts";
import type { Round } from "./store/rounds.ts";
import type { TasksTask } from "./tasks-client.ts";

type Deps = Pick<CommandDeps, "store" | "ship" | "bb" | "drive" | "registry" | "now" | "files">;
export const isLocalReview = (task: TasksTask) =>
  /^`?none`?(?:$|[.;:]|\s*\()/iu.test(parseBriefRemoteLine(task.description) ?? "");
const fail = (reason: string): never =>
  refuseWith(reason, "check bb captain round show and the task's branch, then retry");
function commit(value: string | null, label: string) {
  if (!value || !FULL_SHA_RE.test(value)) return fail("missing or unpushed " + label);
  return value.toLowerCase();
}

async function localScope(deps: Deps, projectId: string, branch: string, target: string | null) {
  const [{ primaryHostId }, p] = await Promise.all([
    deps.bb.sdk.system.config(),
    deps.bb.sdk.projects.get({ projectId }),
  ]);
  const source = p.sources?.find((s) => s.hostId === primaryHostId);
  if (!source?.path) return fail("Remote: none requires a checkout on the server host");
  const baseRef =
    target ??
    (await deps.bb.sdk.projects.branches({ projectId: p.id, hostId: source.hostId }))
      .defaultWorktreeBaseBranch;
  if (!baseRef || !isSafeRef(baseRef)) return fail("missing local review baseline");
  const rev = async (ref: string) =>
    commit(
      (
        await promisify(execFile)(
          "git",
          ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
          { cwd: source.path, timeout: 10000 },
        )
      ).stdout.trim(),
      ref,
    );
  const repo = "local:" + projectId + ":" + source.path;
  return {
    repo,
    targetRepo: repo,
    branch,
    baseRef,
    baseSha: await rev(FULL_SHA_RE.test(baseRef) ? baseRef : "refs/heads/" + baseRef),
    currentSha: await rev("refs/heads/" + branch),
  };
}
async function resolveScope(
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  branch: string,
  baseline: string | null,
) {
  const project = findCaptainRepo(captain, task.key, task.projectId);
  if (!project || !isSafeRef(branch)) return fail("missing project or invalid review branch");
  const briefTarget = parseBriefTargetBranch(task.description);

  const target = briefTarget ?? baseline;
  if (target && !isSafeRef(target)) return fail("invalid review baseline");
  if (isLocalReview(task)) return localScope(deps, project.bbProjectId, branch, target);
  const dir = deps.registry.driveDir(captain.threadId);
  const repos = parseRepoLinesFromDrive(
    dir ? deps.drive.read(join(dir, "repos", taskPrefix(task.key) + ".md")) : null,
  );
  const repo = repos[0];
  if (repos.length !== 1 || !repo)
    return fail("expected one Repo: owner/repo in the Captain Drive");
  const provider = deps.ship.provider;
  const signal = AbortSignal.timeout(20000);
  const info = await provider.readRepoInfo(repo, signal);
  if (info.nameWithOwner.toLowerCase() !== repo.toLowerCase()) return fail("mismatched repo");
  const baseRef = target ?? info.defaultBranch;
  if (!baseRef) return fail("missing target branch");
  const targetRepo = info.isFork && info.parent ? info.parent : repo;
  const [base, head] = await Promise.all([
    provider.readBranchHead(targetRepo, baseRef, signal),
    provider.readBranchHead(repo, branch, signal),
  ]);
  return {
    repo,
    targetRepo,
    branch,
    baseRef,
    baseSha: commit(base, baseRef),
    currentSha: commit(head, branch),
  };
}

export function roundSeed(deps: Pick<Deps, "files">, round: Round) {
  const diff =
    round.priorSha === null
      ? "git diff " + round.baseSha + "..." + round.currentSha
      : round.priorBase !== round.baseSha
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
  restart?: string,
): Promise<Round> {
  const old = deps.store.reviewRound(captain.threadId, task.id);
  if (restart) {
    if (!old || old.reviewerThreadId !== restart)
      return fail("missing round or superseded reviewer");
    return old;
  }
  const briefTarget = parseBriefTargetBranch(task.description);
  if (baseline && briefTarget && baseline !== briefTarget) fail("baseline disagrees with target");
  const scope = await resolveScope(
    deps,
    captain,
    task,
    branch,
    baseline ?? old?.standaloneBaseline ?? null,
  );
  if (old) {
    checkBase(old, scope, task.key);
    if (old.currentSha !== scope.currentSha || old.branch !== branch)
      return fail("review head changed, use round rescope or tell");
    return old;
  }
  return {
    ...scope,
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
type Scope = Awaited<ReturnType<typeof resolveScope>>;
function checkBase(round: Round, s: Scope, key: string) {
  if (round.repo !== s.repo || round.targetRepo !== s.targetRepo) fail("mismatched repo");
  if (round.baseRef !== s.baseRef || round.baseSha !== s.baseSha)
    refuseWith(
      "base changed without rescope",
      "bb captain round rescope " + key + " --reason <why>",
    );
}
export async function advanceRound(
  deps: Deps,
  captain: Captain,
  task: TasksTask,
  round: Round,
  reason?: string,
  final = false,
) {
  const scope = await resolveScope(deps, captain, task, round.branch, round.standaloneBaseline);
  if (scope.repo !== round.repo || scope.targetRepo !== round.targetRepo) fail("mismatched repo");
  if (!reason) checkBase(round, scope, task.key);
  const reportFloor =
    deps.store.latestReviewReport(captain.threadId, task.id, round.reviewerThreadId)?.id ?? 0;
  // Retry an interrupted delivery without consuming another round.
  if (!reason && round.currentSha === scope.currentSha && reportFloor === round.reportFloor)
    return final && !round.finalRound
      ? deps.store.saveRound({ ...round, finalRound: true }, deps.now())
      : round;
  if (round.finalRound) refuseWith("final round cannot advance", "bb captain ask");
  return deps.store.saveRound(
    {
      ...round,
      ...scope,
      finalRound: final,
      round: round.round + 1,
      priorSha: round.currentSha,
      priorBase: round.baseSha,
      checkEvidence: [],
      sourceReportToken: null,
      sourceReportCommentId: null,
      reportFloor,
      rescopeReason: reason ?? null,
    },
    deps.now(),
  );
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

function validateBatch(round: Round, head: string, body: string) {
  const heads = body.toLowerCase().match(/\b[0-9a-f]{40}\b/gu);
  if (heads?.[0] !== head) fail("review report head mismatch");
  const count = Number(/^Final:\s+(\d+)\s+findings?\b/iu.exec(body)?.[1]);
  if (!Number.isInteger(count)) fail("expected Final: N findings at <full SHA>");
  const ids = new Set(body.match(/\bF[0-9]+\b/gu));
  if (
    round.findings.filter((f) => ids.has(f.id)).length < count ||
    [...ids].some((id) => !round.findings.some((f) => f.id === id))
  )
    refuseWith(
      "record all reported finding IDs first",
      round.finalRound ? "bb captain ask for a serious new regression" : "bb captain round update",
    );
}
function requirePassEvidence(round: Round) {
  if (
    round.finalRound &&
    round.findings.some(
      (f) =>
        f.introduced === round.round &&
        (f.blocker || /^(critical|high|serious|p[01])$/iu.test(f.severity)),
    )
  )
    refuseWith("serious new regression in final round", "bb captain ask");
  const open = round.findings.filter((f) => f.blocker && !Object.hasOwn(round.dispositions, f.id));
  if (open.length) fail("unresolved blockers: " + open.map((f) => f.id).join(", "));
  if (!round.checkEvidence.length) fail("missing Captain check evidence");
}
/** Validate before any ship preparation. The returned function rechecks the
 * captured target and saves the citation only if both observed versions still match. */
export async function verifyRound(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  head: string | null,
  passed: boolean,
  token?: string,
) {
  const round = deps.store.reviewRound(captain.threadId, task.id);
  if (!round) return fail("missing review round");
  const scope = await resolveScope(deps, captain, task, round.branch, round.standaloneBaseline);
  checkBase(round, scope, task.key);
  if (head !== round.currentSha || head !== scope.currentSha) return fail("review head moved");
  const role = deps.store.crewRole(round.reviewerThreadId);
  if (role?.role !== "review" || role.captainId !== captain.threadId) fail("wrong Review thread");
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
  if (!isLocalReview(task))
    checkTarget(round, task, await deps.ship.verifyTarget(deps, captain, task, head));
  return async (ship?: { prepared: Extract<ShipPrepared, { ok: true }> | null } | null) => {
    if (ship) {
      if (ship.prepared) {
        checkTarget(round, task, ship.prepared.classified);
        if (ship.prepared.summary.headMoved) fail("review head moved");
      }
      checkTarget(round, task, await deps.ship.verifyTarget(deps, captain, task, head));
      const latest = await resolveScope(
        deps,
        captain,
        task,
        round.branch,
        round.standaloneBaseline,
      );
      checkBase(round, latest, task.key);
      if (head !== latest.currentSha) fail("review head moved");
    }
    if (
      deps.store.reviewRound(captain.threadId, task.id)?.version !== round.version ||
      deps.store.latestReviewReport(captain.threadId, task.id, round.reviewerThreadId)?.id !==
        report.id
    )
      fail("round or report changed");
    if (round.sourceReportToken !== report.token)
      deps.store.saveRound(
        { ...round, sourceReportToken: report.token!, sourceReportCommentId: report.commentId },
        deps.now(),
      );
  };
}
