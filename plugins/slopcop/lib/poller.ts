import { Duration, Effect, Schedule } from "effect";
import type { Store } from "./db";
import { dispatchTarget, findReviewThread, recordSkip } from "./dispatcher";
import { createGhClient } from "./gh";
import {
  computeIssueTriggers,
  computeTriggers,
  describeTrust,
  evaluateRule,
  findMatchingKeyword,
  isTrustedAuthor,
  matchesPrDescription,
} from "./matcher";
import { settleClosedReviewThreads, type Reconciler } from "./reconcile";
import { hydrateFiles, messageOf, recover, type ServerContext } from "./server-context";
import type {
  CommentTriggerEvent,
  GitHubIssue,
  PullRequest,
  Rule,
  Trigger,
  TriggerComment,
  TriggerCommentSource,
} from "./types";

function triggerEventId(
  trigger: Trigger,
  pullRequest: PullRequest,
  comment?: { source: TriggerCommentSource; commentId: string },
): string {
  if (comment !== undefined) {
    return `comment:${comment.source}:${comment.commentId}`;
  }
  return `${trigger}:${pullRequest.headRefOid}`;
}

function hasAlreadyRun(
  store: Store,
  rule: Rule,
  pullRequest: PullRequest,
  eventId: string,
): boolean {
  return store.hasRunFor(
    rule.id,
    rule.repo,
    "pull_request",
    pullRequest.number,
    rule.dedupe === "once_per_head_sha" ? pullRequest.headRefOid : null,
    rule.dedupe === "once_per_trigger_event" ? eventId : null,
  );
}

function enqueueMatchingComment(
  store: Store,
  repo: string,
  source: TriggerCommentSource,
  commentRules: Rule[],
  comment: TriggerComment,
): void {
  for (const rule of commentRules) {
    // GitHub timestamps have second precision. The one-second margin
    // keeps a comment made just after rule creation from disappearing.
    const enabledAt = rule.commentTriggerEnabledAt ?? rule.updatedAt;
    if (comment.createdAt < enabledAt - 1_000) continue;
    const keyword = findMatchingKeyword(comment.body, rule.commentKeywords);
    if (keyword === null) continue;
    store.enqueueCommentEvent({
      ruleId: rule.id,
      source,
      commentId: comment.id,
      repo,
      prNumber: comment.prNumber,
      author: comment.author ?? "unknown",
      authorAssociation: String(comment.authorAssociation),
      matchedKeyword: keyword,
      url: comment.url,
      createdAt: comment.createdAt,
      status: "pending",
      detail: null,
    });
  }
}

const ingestCommentEvents = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  repoRules: Rule[],
  pullRequests: Map<number, PullRequest>,
) {
  const commentRules = repoRules.filter((rule) => rule.triggers.includes("comment_matches"));
  if (commentRules.length === 0) return;

  const pollStartedAt = Date.now();
  const earliestRule = Math.min(
    ...commentRules.map((rule) => rule.commentTriggerEnabledAt ?? rule.updatedAt),
  );
  const sources: TriggerCommentSource[] = ["issue", "review"];
  for (const source of sources) {
    const cursor = ctx.store.getCommentCursor(repo, source) ?? earliestRule;
    const since = Math.max(0, cursor - 5_000);
    yield* Effect.gen(function* () {
      const gh = ctx.getGh();
      const ghLogin = ctx.getGhLogin();
      const listRecent =
        source === "issue" ? gh.listRecentIssueComments : gh.listRecentReviewComments;
      const comments = yield* listRecent(repo, since);
      for (const comment of comments) {
        if (!pullRequests.has(comment.prNumber)) continue;
        if (ghLogin !== null && comment.author?.toLowerCase() === ghLogin.toLowerCase()) {
          continue;
        }
        enqueueMatchingComment(ctx.store, repo, source, commentRules, comment);
      }
      ctx.store.setCommentCursor(repo, source, pollStartedAt);
    }).pipe(
      recover((error) =>
        Effect.logWarning(`comment poll failed for ${repo} (${source}): ${messageOf(error)}`),
      ),
    );
  }
});

const processCommentEvent = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  repoRules: Rule[],
  pullRequests: Map<number, PullRequest>,
  maxConcurrent: number,
  event: CommentTriggerEvent,
): Effect.fn.Return<"continue" | "cap_reached"> {
  const rule = repoRules.find((candidate) => candidate.id === event.ruleId);
  const pullRequest = pullRequests.get(event.prNumber);
  if (rule === undefined || pullRequest === undefined) {
    ctx.store.finishCommentEvent(
      event.ruleId,
      event.source,
      event.commentId,
      "ignored",
      rule === undefined ? "rule is no longer enabled" : "PR is not open",
    );
    return "continue";
  }

  const eventId = triggerEventId("comment_matches", pullRequest, event);
  if (!isTrustedAuthor(event.authorAssociation, rule.requesterTrust)) {
    const reason = `requester @${event.author} is ${event.authorAssociation}, and this rule only accepts ${describeTrust(rule.requesterTrust)}`;
    recordSkip(ctx.store, rule, pullRequest, reason, "comment_matches", eventId);
    ctx.store.finishCommentEvent(event.ruleId, event.source, event.commentId, "ignored", reason);
    ctx.announce();
    return "continue";
  }

  yield* hydrateFiles(ctx, [rule], repo, pullRequest);
  // A trusted requester can ask for a review on another person's PR. The
  // requester gate above replaces the PR-author gate for this trigger.
  const result = evaluateRule(rule, pullRequest, "comment_matches", {
    skipAuthorTrust: true,
  });
  if (!result.matched) {
    if (result.blockedByTrust) {
      recordSkip(ctx.store, rule, pullRequest, result.reason, "comment_matches", eventId);
      ctx.announce();
    }
    ctx.store.finishCommentEvent(
      event.ruleId,
      event.source,
      event.commentId,
      "ignored",
      result.reason,
    );
    return "continue";
  }
  // Every request comment is its own explicit ask, so the rule's dedupe
  // policy, which governs automatic triggers, never swallows one.
  if (ctx.store.hasRunFor(rule.id, rule.repo, "pull_request", pullRequest.number, null, eventId)) {
    ctx.store.finishCommentEvent(
      event.ruleId,
      event.source,
      event.commentId,
      "processed",
      "dedupe policy already matched a run",
    );
    return "continue";
  }
  if (ctx.store.countReviewing() >= maxConcurrent) return "cap_reached";
  // A request made while the PR's review is still running waits for it,
  // then continues the same thread.
  const reviewThread = yield* Effect.promise(() => findReviewThread(ctx, rule, pullRequest));
  if (reviewThread.kind === "busy") return "continue";

  // A stop waits for the dispatch and its record; a request left pending
  // would be dispatched again once the PR's head moves.
  yield* Effect.uninterruptible(
    Effect.promise(async () => {
      await dispatchTarget(ctx, rule, pullRequest, {
        trigger: "comment_matches",
        triggerEventId: eventId,
        reviewThread,
        triggerRequest: {
          author: event.author,
          keyword: event.matchedKeyword,
          url: event.url,
        },
      });
      ctx.store.finishCommentEvent(event.ruleId, event.source, event.commentId, "processed", null);
    }),
  );
  return "continue";
});

const processCommentEvents = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  repoRules: Rule[],
  pullRequests: Map<number, PullRequest>,
  maxConcurrent: number,
) {
  for (const event of ctx.store.listPendingCommentEvents(repo)) {
    const outcome = yield* processCommentEvent(
      ctx,
      repo,
      repoRules,
      pullRequests,
      maxConcurrent,
      event,
    );
    if (outcome === "cap_reached") return;
  }
});

const evaluatePullRequestRule = Effect.fnUntraced(function* (
  ctx: ServerContext,
  rule: Rule,
  pullRequest: PullRequest,
  lifecycleTriggers: Trigger[],
  maxConcurrent: number,
): Effect.fn.Return<"dispatched" | "deferred" | "none"> {
  const triggers = lifecycleTriggers.slice();
  if (lifecycleTriggers.includes("ready_for_review") && matchesPrDescription(rule, pullRequest)) {
    triggers.push("pr_description_matches");
  }
  for (const trigger of triggers) {
    const result = evaluateRule(rule, pullRequest, trigger);
    if (!result.matched) {
      if (result.blockedByTrust) {
        const eventId = triggerEventId(trigger, pullRequest);
        recordSkip(ctx.store, rule, pullRequest, result.reason, trigger, eventId);
        ctx.announce();
      }
      continue;
    }
    const eventId = triggerEventId(trigger, pullRequest);
    if (hasAlreadyRun(ctx.store, rule, pullRequest, eventId)) continue;
    if (ctx.store.countReviewing() >= maxConcurrent) {
      yield* Effect.logInfo(
        `concurrency cap reached (${maxConcurrent}); ${rule.name} will retry next poll`,
      );
      return "deferred";
    }
    yield* Effect.promise(() =>
      dispatchTarget(ctx, rule, pullRequest, { trigger, triggerEventId: eventId }),
    );
    return "dispatched";
  }
  return "none";
});

const dispatchPullRequestTriggers = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  pullRequestRules: Rule[],
  pullRequest: PullRequest,
  lifecycleTriggers: Trigger[],
  maxConcurrent: number,
) {
  // A stop waits for this PR's dispatches and the mark that records
  // them; without the mark, the next pass sees the same edge again.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      let deferred = false;
      for (const rule of pullRequestRules) {
        const outcome = yield* evaluatePullRequestRule(
          ctx,
          rule,
          pullRequest,
          lifecycleTriggers,
          maxConcurrent,
        );
        if (outcome === "deferred") {
          deferred = true;
          break;
        }
      }
      if (!deferred) {
        ctx.store.markSeen(
          repo,
          pullRequest.number,
          pullRequest.headRefOid,
          pullRequest.isDraft,
          Date.now(),
        );
      }
    }),
  );
});

const pollPullRequests = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  repoRules: Rule[],
  pullRequestRules: Rule[],
  maxConcurrent: number,
) {
  yield* Effect.gen(function* () {
    const pullRequests = yield* ctx.getGh().listOpenPullRequests(repo);
    const repoBootstrapped = ctx.store.isBootstrapped(repo);
    if (!repoBootstrapped) {
      yield* Effect.logInfo(
        `bootstrapping ${repo}: recording ${pullRequests.length} open PR(s) as backlog`,
      );
    }

    const pullRequestsByNumber = new Map(
      pullRequests.map((pullRequest) => [pullRequest.number, pullRequest]),
    );
    yield* settleClosedReviewThreads(ctx, repo, pullRequestsByNumber);
    yield* ingestCommentEvents(ctx, repo, repoRules, pullRequestsByNumber);
    yield* processCommentEvents(ctx, repo, repoRules, pullRequestsByNumber, maxConcurrent);

    const watchStartedAt = Math.min(...pullRequestRules.map((rule) => rule.createdAt));
    for (const pullRequest of pullRequests) {
      const seen = ctx.store.getSeen(repo, pullRequest.number);
      // The cursor tracks transitions. Comment requests were processed above
      // even for unchanged heads, and deferred dispatches never advance it.
      if (seen?.headSha === pullRequest.headRefOid && seen.wasDraft === pullRequest.isDraft) {
        continue;
      }
      const lifecycleTriggers = computeTriggers({
        seen,
        isDraft: pullRequest.isDraft,
        headSha: pullRequest.headRefOid,
        repoBootstrapped,
        createdAt: pullRequest.createdAt,
        watchStartedAt,
      });
      if (lifecycleTriggers.length === 0) {
        ctx.store.markSeen(
          repo,
          pullRequest.number,
          pullRequest.headRefOid,
          pullRequest.isDraft,
          Date.now(),
        );
        continue;
      }

      yield* hydrateFiles(ctx, pullRequestRules, repo, pullRequest);
      yield* dispatchPullRequestTriggers(
        ctx,
        repo,
        pullRequestRules,
        pullRequest,
        lifecycleTriggers,
        maxConcurrent,
      );
    }
    if (!repoBootstrapped) ctx.store.markBootstrapped(repo, Date.now());
  }).pipe(recover((error) => Effect.logWarning(`PR poll failed for ${repo}: ${messageOf(error)}`)));
});

const dispatchIssueRules = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  issueRules: Rule[],
  issue: GitHubIssue,
  trigger: Trigger,
  maxConcurrent: number,
) {
  // A stop waits for this issue's dispatches and the mark that records them.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      let retry = false;
      for (const rule of issueRules) {
        const result = evaluateRule(rule, issue, trigger);
        if (!result.matched) {
          if (result.blockedByTrust) {
            recordSkip(ctx.store, rule, issue, result.reason, "new_issue", null);
            ctx.announce();
          }
          continue;
        }
        const alreadyRan = ctx.store.hasRunFor(rule.id, repo, "issue", issue.number, null);
        if (alreadyRan) continue;
        if (ctx.store.countReviewing() >= maxConcurrent) {
          retry = true;
          yield* Effect.logInfo(
            `concurrency cap reached (${maxConcurrent}); ${rule.name} will retry next poll`,
          );
          continue;
        }
        yield* Effect.promise(() => dispatchTarget(ctx, rule, issue, { trigger: "new_issue" }));
      }
      if (!retry) ctx.store.markIssueSeen(repo, issue.number, Date.now());
    }),
  );
});

const pollIssues = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  issueRules: Rule[],
  maxConcurrent: number,
) {
  yield* Effect.gen(function* () {
    const issueNumbers = yield* ctx.getGh().listOpenIssueNumbers(repo);
    const repoBootstrapped = ctx.store.isIssueBootstrapped(repo);
    if (!repoBootstrapped) {
      yield* Effect.logInfo(
        `bootstrapping ${repo}: recording ${issueNumbers.length} open issue(s) as backlog`,
      );
    }

    for (const issueNumber of issueNumbers) {
      const seen = ctx.store.hasSeenIssue(repo, issueNumber);
      const triggers = computeIssueTriggers({ seen, repoBootstrapped });
      if (triggers.length === 0) {
        if (!seen) ctx.store.markIssueSeen(repo, issueNumber, Date.now());
        continue;
      }
      const issue = yield* ctx.getGh().getIssue(repo, issueNumber);
      yield* dispatchIssueRules(ctx, repo, issueRules, issue, triggers[0]!, maxConcurrent);
    }
    if (!repoBootstrapped) ctx.store.markIssueBootstrapped(repo, Date.now());
  }).pipe(
    recover((error) => Effect.logWarning(`issue poll failed for ${repo}: ${messageOf(error)}`)),
  );
});

function isPullRequestTrigger(trigger: Trigger): boolean {
  return (
    trigger === "ready_for_review" ||
    trigger === "new_commits" ||
    trigger === "pr_description_matches" ||
    trigger === "comment_matches"
  );
}

/**
 * One polling pass. It settles runs whose threads finished unobserved, then
 * detects PR edges and new issues and evaluates the applicable rules for
 * each target. A stop interrupts the pass between GitHub reads but never
 * between a dispatch and the bookkeeping that records it: split apart, a run
 * row could stay `dispatched` behind a thread that was spawned anyway, or
 * the next pass could take the same trigger for new and dispatch it again.
 */
const poll = Effect.fnUntraced(function* (
  ctx: ServerContext,
  reconciler: Reconciler,
  maxConcurrent: number,
) {
  yield* reconciler.reconcileReviewing();
  const rules = ctx.store.listRules().filter((rule) => rule.enabled);
  const repos = [...new Set(rules.map((rule) => rule.repo))];

  for (const repo of repos) {
    const repoRules = rules.filter((candidate) => candidate.repo === repo);
    const pullRequestRules = repoRules.filter((rule) => rule.triggers.some(isPullRequestTrigger));
    const issueRules = repoRules.filter((rule) => rule.triggers.includes("new_issue"));

    if (pullRequestRules.length > 0) {
      yield* pollPullRequests(ctx, repo, repoRules, pullRequestRules, maxConcurrent);
    }
    if (issueRules.length > 0) {
      yield* pollIssues(ctx, repo, issueRules, maxConcurrent);
    }
  }
});

/**
 * Signs in, then polls until bb stops the service. A stop interrupts the pass
 * wherever it is and kills any `gh` call in flight. GitHub being out of reach
 * fails the service, so bb restarts it with backoff.
 */
export function createWatcher(ctx: ServerContext, reconciler: Reconciler) {
  return Effect.gen(function* () {
    const initial = yield* Effect.promise(() => ctx.readSettings());
    const gh = createGhClient(initial.ghPath);
    ctx.setGh(gh);
    const ghLogin = yield* gh
      .authenticatedLogin()
      .pipe(Effect.tapError(() => Effect.sync(ctx.failGhCheck)));
    ctx.setGhLogin(ghLogin);
    if (ghLogin === null) {
      ctx.bb.status.needsConfiguration(
        "`gh` is not authenticated on this machine. Run `gh auth login`, then reload the plugin.",
      );
      return;
    }
    yield* Effect.logInfo(`gh authenticated as ${ghLogin}`);

    // Each pass reads the settings afresh, and its own interval spaces it from the next.
    const pass = Effect.gen(function* () {
      const values = yield* Effect.promise(() => ctx.readSettings());
      yield* poll(ctx, reconciler, values.maxConcurrent).pipe(
        recover((error) => Effect.logError(`poll pass failed: ${messageOf(error)}`)),
      );
      return values.pollSeconds;
    });
    yield* Effect.repeat(
      pass,
      Schedule.identity<number>().pipe(
        Schedule.modifyDelay(({ output }) => Effect.succeed(Duration.seconds(output))),
      ),
    );
  });
}
