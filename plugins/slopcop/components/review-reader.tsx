import { memo, useMemo } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { feedbackContract, type ReviewDetail } from "../lib/feedback-contract";
import {
  CommentBody,
  CommentLink,
  FindingCard,
  RatingField,
  reviewOptions,
  findingOptions,
} from "./review-comment";
import { useFeedback } from "./use-feedback";

type Navigation = {
  back: (() => void) | null;
  previous: (() => void) | null;
  next: (() => void) | null;
};

function Toolbar({ back, previous, next, run }: Navigation & { run?: ReviewDetail["run"] }) {
  const navigate = useBbNavigate();
  const thread = run?.threadId;
  return (
    <header className="flex min-w-0 shrink-0 items-center gap-1 border-b border-border px-3 py-2">
      {back ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Back to reviews"
          onClick={back}
          className="max-md:size-11 pointer-coarse:size-11"
        >
          <Icon name="ArrowLeft" aria-hidden />
        </Button>
      ) : null}
      {run ? (
        <Button
          variant="ghost"
          size="sm"
          asChild
          className="min-w-11 shrink max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <UrlLink
            href={`https://github.com/${run.repo}/pull/${run.prNumber}`}
            title={`${run.repo}#${run.prNumber} on GitHub`}
          >
            <Icon name="GitPullRequest" data-icon="inline-start" aria-hidden />
            <span className="truncate">{run.repo}</span>
            <span className="shrink-0 text-muted-foreground">#{run.prNumber}</span>
            <Icon name="ArrowUpRight" data-icon="inline-end" aria-hidden />
          </UrlLink>
        </Button>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {thread ? (
          <Button
            variant="ghost"
            tone="muted"
            size="sm"
            onClick={() => navigate.toThread(thread)}
            className="max-md:min-h-11 pointer-coarse:min-h-11 @max-[32rem]/reader:w-11 @max-[32rem]/reader:px-0"
            aria-label="Open review thread"
          >
            <Icon name="MessageSquare" data-icon="inline-start" aria-hidden />
            <span className="@max-[32rem]/reader:hidden">Thread</span>
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          aria-label="Previous review"
          className="max-md:size-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-keyshortcuts="k"
          disabled={!previous}
          onClick={previous ?? undefined}
        >
          <Icon name="ChevronUp" aria-hidden />
          <Kbd className="@max-[38rem]/reader:hidden">K</Kbd>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Next review"
          className="max-md:size-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-keyshortcuts="j"
          disabled={!next}
          onClick={next ?? undefined}
        >
          <Icon name="ChevronDown" aria-hidden />
          <Kbd className="@max-[38rem]/reader:hidden">J</Kbd>
        </Button>
      </div>
    </header>
  );
}

function Completion({ review, offline }: { review: ReviewDetail; offline: boolean }) {
  const { run, comments } = review;
  const excerpts = comments.filter((item) => item.body === null);
  const remote = run.mode === "live" && excerpts.some((item) => item.githubId);
  const completion = useRpcQuery({
    contract: feedbackContract,
    method: "completeReview",
    input: { runId: run.id },
    enabled: remote && !offline,
  });
  if (!excerpts.length) return null;
  return (
    <output className="flex items-center gap-2 text-xs text-muted-foreground">
      {completion.isFetching ? (
        <>
          <Spinner />
          Loading full comments…
        </>
      ) : (
        <>
          <span>
            {remote
              ? "Some comments are only available as saved excerpts."
              : "This older review was saved as an excerpt."}
          </span>
          {remote && !offline ? (
            <Button variant="outline" size="sm" onClick={completion.refetch}>
              Retry
            </Button>
          ) : null}
        </>
      )}
    </output>
  );
}

const ReviewOverview = memo(function ReviewOverview({
  review,
  offline,
}: {
  review: ReviewDetail;
  offline: boolean;
}) {
  const { run, comments } = review;
  const summaries = comments.filter((item) => item.kind !== "inline");
  const title = run.prTitle || `Pull request #${run.prNumber}`;
  return (
    <>
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="truncate text-xl font-semibold tracking-tight" title={title}>
          {title}
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {run.mode === "shadow" ? <Badge variant="info">Shadow</Badge> : null}
          {run.prAuthor ? (
            <span className="truncate" title={run.prAuthor}>
              @{run.prAuthor}
            </span>
          ) : null}
          <span className="truncate" title={run.ruleName}>
            {run.ruleName}
          </span>
          {run.headSha ? (
            <span className="truncate font-mono" title={run.headSha}>
              {run.headSha.slice(0, 8)}
            </span>
          ) : null}
          <span className="truncate">
            {new Date(run.startedAt).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </span>
        </div>
      </div>
      {run.status.startsWith("commented_") ? (
        <Alert variant="warning">
          <AlertDescription>
            {run.detail ?? "Some comments have uncertain attribution."}
          </AlertDescription>
        </Alert>
      ) : null}
      <Completion review={review} offline={offline} />
      {summaries.length ? (
        <Collapsible defaultOpen>
          <div className="flex min-w-0 items-center justify-between">
            <CollapsibleTrigger asChild>
              <Button
                variant="plain"
                size="sm"
                className="group/summary px-0 max-md:min-h-11 pointer-coarse:min-h-11"
              >
                Summary
                <Icon
                  name="ChevronRight"
                  data-icon="inline-end"
                  aria-hidden
                  className="group-data-[state=open]/summary:rotate-90"
                />
              </Button>
            </CollapsibleTrigger>
            {summaries.length === 1 ? <CommentLink url={summaries[0].url} /> : null}
          </div>
          <CollapsibleContent className="flex min-w-0 flex-col gap-3 pt-2">
            {summaries.map((item, index) => (
              <div key={item.url ?? item.githubId ?? "shadow"} className="min-w-0">
                {summaries.length > 1 ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {item.kind === "reply" ? "Reply" : `Comment ${index + 1}`}
                    <CommentLink url={item.url} />
                  </div>
                ) : null}
                <CommentBody text={item.body ?? item.bodyExcerpt} excerpt={item.body === null} />
              </div>
            ))}
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </>
  );
});

function SaveError({ feedback }: { feedback: ReturnType<typeof useFeedback> }) {
  const { conflict, error } = feedback;
  return (
    <>
      {conflict ? (
        <Alert variant="warning">
          <AlertDescription>
            <p>
              Feedback changed on another device. Keep this draft to edit it before replacing the
              saved version.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={feedback.reset}>
                Load saved
              </Button>
              <Button size="sm" variant="outline" onClick={feedback.keepDraft}>
                Keep draft
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : error ? (
        <p className="text-sm text-destructive-text" role="alert">
          {error.code === "invalid"
            ? error.message
            : "Feedback could not be saved. Your draft is still here."}
        </p>
      ) : null}
    </>
  );
}

function FeedbackBar({
  feedback,
  next,
  offline,
}: {
  feedback: ReturnType<typeof useFeedback>;
  next: Navigation["next"];
  offline: boolean;
}) {
  const { pending, dirty, conflict, saved, clearing } = feedback;
  const canSave = dirty && !pending && !conflict && !offline;
  return (
    <footer className="max-h-[55%] shrink-0 overflow-y-auto overscroll-contain border-t border-border bg-background [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div className="mx-auto flex max-w-4xl flex-col gap-2 px-4 py-3 @min-[40rem]/reader:px-8">
        <SaveError feedback={feedback} />
        <div className="flex min-w-0 items-center gap-2">
          <span className="mr-auto truncate text-sm font-medium">Overall feedback</span>
          {dirty ? (
            <span className="truncate text-xs text-muted-foreground">Unsaved</span>
          ) : saved ? (
            <span className="flex shrink-0 items-center gap-1 text-xs text-success-foreground">
              <Icon name="Check" className="size-3.5" aria-hidden />
              Saved
            </span>
          ) : null}
          <span
            className="truncate text-xs text-muted-foreground"
            title="Feedback stays in BB and is never posted to GitHub"
          >
            Private to you
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-2 @min-[44rem]/reader:flex-row @min-[44rem]/reader:items-start">
          <RatingField
            label="Overall feedback"
            rating={feedback.value.rating}
            note={feedback.value.note}
            options={reviewOptions}
            disabled={pending}
            onChange={(rating, note) => feedback.edit((prev) => ({ ...prev, rating, note }))}
          />
          <div className="ml-auto flex max-w-full items-center gap-2">
            {dirty ? (
              <Button
                variant="ghost"
                tone="muted"
                size="icon-sm"
                className="max-md:size-11 pointer-coarse:size-11"
                aria-label="Discard changes"
                disabled={pending}
                onClick={feedback.reset}
              >
                <Icon name="RotateCcw" aria-hidden />
              </Button>
            ) : null}
            {next && !clearing ? (
              <Button
                variant="outline"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={!canSave}
                onClick={() => feedback.save(next)}
              >
                Save &amp; next
              </Button>
            ) : null}
            <Button
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              variant={clearing ? "destructive" : "default"}
              disabled={!canSave}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              onClick={() => feedback.save()}
            >
              {pending ? <Spinner /> : null}
              {pending
                ? "Saving…"
                : clearing
                  ? "Remove feedback"
                  : saved
                    ? "Save changes"
                    : "Save feedback"}
            </Button>
          </div>
        </div>
      </div>
    </footer>
  );
}

function ReviewForm({
  review,
  offline,
  refresh,
  next,
}: {
  review: ReviewDetail;
  offline: boolean;
  refresh: () => Promise<void>;
  next: Navigation["next"];
}) {
  const feedback = useFeedback(review, refresh);
  const findings = useMemo(
    () => review.comments.filter((item) => item.kind === "inline"),
    [review.comments],
  );
  const values = new Map(feedback.value.findings.map((item) => [item.githubId, item]));
  const remaining = new Set(
    feedback.value.findings.filter((item) => item.rating || item.note).map((item) => item.githubId),
  );
  for (const item of findings) if (item.githubId) remaining.delete(item.githubId);
  const rated = feedback.value.findings.filter(
    (item) => !remaining.has(item.githubId) && (item.rating || item.note.trim()),
  ).length;
  return (
    <form
      onSubmit={(event) => event.preventDefault()}
      aria-label="Review feedback"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={(event) => {
        if (!isNonImeKey(event, "Enter") || !(event.ctrlKey || event.metaKey)) return;
        event.stopPropagation();
        event.preventDefault();
        if (!feedback.conflict && !offline && !feedback.clearing) void feedback.save();
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="mx-auto flex max-w-4xl min-w-0 flex-col gap-5 px-4 py-5 @min-[40rem]/reader:px-8 @min-[40rem]/reader:py-7">
          <ReviewOverview review={review} offline={offline} />
          {findings.length ? (
            <section aria-label="Findings" className="flex min-w-0 flex-col gap-3">
              <div className="flex items-center gap-2">
                <h3 className="truncate text-sm font-semibold">Findings</h3>
                <Badge variant="count">{findings.length}</Badge>
                {rated > 0 ? (
                  <span className="ml-auto truncate text-xs text-muted-foreground">
                    {rated} of {findings.length} with feedback
                  </span>
                ) : null}
              </div>
              {findings.map((comment) => (
                <FindingCard
                  key={comment.githubId ?? comment.url ?? "shadow"}
                  comment={comment}
                  item={comment.githubId ? values.get(comment.githubId) : undefined}
                  onChange={feedback.editFinding}
                  disabled={feedback.pending}
                />
              ))}
            </section>
          ) : null}
          {Array.from(remaining, (id) => {
            const item = values.get(id)!;
            return (
              <Alert key={id} variant="warning">
                <AlertDescription>
                  <p>
                    This finding is no longer in the review. Clear its feedback to leave it out.
                  </p>
                  <RatingField
                    label={`Removed finding ${id}`}
                    rating={item.rating}
                    note={item.note}
                    disabled={feedback.pending}
                    options={findingOptions}
                    onChange={(rating, note) =>
                      feedback.editFinding({ githubId: id, rating, note })
                    }
                  />
                </AlertDescription>
              </Alert>
            );
          })}
        </div>
      </div>
      <FeedbackBar feedback={feedback} next={next} offline={offline} />
    </form>
  );
}

export function ReviewReader({
  runId,
  offline,
  afterSave,
  ...navigation
}: Navigation & { runId: string; offline: boolean; afterSave: Navigation["next"] }) {
  const query = useRpcQuery({
    contract: feedbackContract,
    method: "reviewDetail",
    input: { runId },
  });
  const review = query.data;
  return (
    <section
      aria-label="Selected review"
      className="flex min-h-0 min-w-0 flex-1 flex-col @container/reader"
    >
      <Toolbar {...navigation} run={review?.run} />
      {query.error ? (
        <div role="alert" className="flex items-center gap-3 px-4 py-3 text-sm text-warning-text">
          <p>
            {review
              ? "This review could not refresh. Showing the last saved version."
              : "Could not load this review."}
          </p>
          <Button size="sm" variant="outline" onClick={query.refetch}>
            Retry
          </Button>
        </div>
      ) : null}
      {review ? (
        <ReviewForm review={review} offline={offline} refresh={query.refetch} next={afterSave} />
      ) : !query.error ? (
        <div
          aria-label="Loading review"
          aria-busy
          className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-6"
        >
          <Skeleton className="h-6 w-3/4" />
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="h-24" />
          <Skeleton className="h-48" />
        </div>
      ) : null}
    </section>
  );
}
