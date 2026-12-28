import { memo, useId, useMemo } from "react";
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
import { FindingMenu, findingAnchor, type ReviewOutline } from "./finding-menu";
import { CommentBody, CommentLink, splitSummary } from "./review-markdown";
import { feedbackContract, findingKey, type ReviewDetail } from "../lib/feedback-contract";
import { FindingCard, RatingField, reviewOptions, findingOptions } from "./review-comment";
import { useFeedback } from "./use-feedback";

type Navigation = {
  position: string | null;
  back: (() => void) | null;
  previous: (() => void) | null;
  next: (() => void) | null;
};

function Toolbar({
  back,
  previous,
  next,
  run,
  position,
  anchor,
  findings,
}: Navigation & ReviewOutline & { run?: ReviewDetail["run"] }) {
  const navigate = useBbNavigate();
  const thread = run?.threadId;
  return (
    <header className="flex min-w-0 shrink-0 items-center gap-1 border-b border-border px-3 py-2.5 max-md:py-2 pointer-coarse:py-2 @max-[32rem]/reader:gap-0.5 @max-[32rem]/reader:px-1.5">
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
          className="min-w-11 shrink max-md:min-h-11 pointer-coarse:min-h-11 @max-[32rem]/reader:px-1"
        >
          <UrlLink
            href={`https://github.com/${run.repo}/pull/${run.prNumber}`}
            title={`${run.repo}#${run.prNumber} on GitHub`}
          >
            <Icon
              name="GitPullRequest"
              data-icon="inline-start"
              aria-hidden
              className="@max-[28rem]/reader:hidden"
            />
            <span className="truncate @max-[36rem]/reader:hidden">{run.repo}</span>
            <span className="truncate @min-[36rem]/reader:hidden">{run.repo.split("/").pop()}</span>
            <span className="shrink-0 text-muted-foreground">#{run.prNumber}</span>
            <Icon name="ArrowUpRight" data-icon="inline-end" aria-hidden />
          </UrlLink>
        </Button>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <FindingMenu anchor={anchor} findings={findings} />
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
        {position ? (
          <span className="mx-2 whitespace-nowrap text-xs text-muted-foreground tabular-nums @max-[36rem]/reader:hidden">
            {position}
          </span>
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
  const missing = comments.filter((item) => item.body === null);
  const canRecover = missing.some((item) =>
    run.mode === "shadow"
      ? Boolean(run.threadId && item.attribution === "marker")
      : Boolean(item.githubId),
  );
  const completion = useRpcQuery({
    contract: feedbackContract,
    method: "completeReview",
    input: { runId: run.id },
    enabled: canRecover && !offline,
  });
  if (!missing.length) return null;
  return (
    <output className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      {completion.isFetching ? (
        <>
          <Spinner />
          <span className="truncate">Loading full review…</span>
        </>
      ) : (
        <>
          <span
            className="truncate"
            title="Only the saved excerpt is available. The original review may have more detail."
          >
            {missing.length === comments.length ? "Saved excerpt" : "Some comments are excerpts"}
          </span>
          {canRecover && !offline ? (
            <Button
              variant="link"
              size="xs"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={completion.refetch}
            >
              Retry
            </Button>
          ) : null}
        </>
      )}
    </output>
  );
}

function ReviewSummary({ summaries }: { summaries: ReviewDetail["comments"] }) {
  if (!summaries.length) return null;
  const sections = summaries.map((item) => ({
    item,
    ...splitSummary(item.body ?? item.bodyExcerpt),
  }));
  const single = sections.length === 1 ? sections[0] : null;
  return (
    <Collapsible defaultOpen>
      <div className="flex min-w-0 items-center gap-2">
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
        <span className="flex-1" />
        {single ? <CommentLink url={single.item.url} /> : null}
      </div>
      <CollapsibleContent className="flex min-w-0 flex-col gap-4 pt-2">
        {sections.map(({ item, text, instructions }, index) => (
          <div key={item.url ?? item.githubId ?? "shadow"} className="flex min-w-0 flex-col gap-2">
            {!single ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {item.kind === "reply" ? "Reply" : `Comment ${index + 1}`}
                <CommentLink url={item.url} />
              </div>
            ) : null}
            <CommentBody text={text} excerpt={item.body === null} />
            {instructions ? (
              <Collapsible>
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="plain"
                    size="xs"
                    tone="muted"
                    className="group/guide px-0 max-md:min-h-11 pointer-coarse:min-h-11"
                  >
                    <Icon name="Repeat" data-icon="inline-start" aria-hidden />
                    How to request another pass
                    <Icon
                      name="ChevronDown"
                      data-icon="inline-end"
                      aria-hidden
                      className="group-data-[state=open]/guide:rotate-180"
                    />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-2 text-muted-foreground">
                  <CommentBody text={instructions} compact />
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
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
  const title = run.prTitle || `Pull request #${run.prNumber}`;
  const date = new Date(run.startedAt);
  return (
    <>
      <div className="flex min-w-0 flex-col gap-2.5">
        <h2
          className="truncate text-xl font-semibold tracking-tight @min-[42rem]/reader:text-[1.375rem]"
          title={title}
        >
          {title}
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
          {run.mode === "shadow" ? (
            <Badge variant="info" size="sm">
              Shadow
            </Badge>
          ) : null}
          {run.prAuthor ? (
            <span className="truncate" title={run.prAuthor}>
              @{run.prAuthor}
            </span>
          ) : null}
          <span
            className="inline-flex min-w-0 max-w-full items-center gap-1.5"
            title={run.ruleName}
          >
            <Icon name="Workflow" className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{run.ruleName}</span>
          </span>
          {run.headSha ? (
            <span className="inline-flex min-w-0 items-center gap-1 font-mono" title={run.headSha}>
              <span className="truncate">{run.headSha.slice(0, 8)}</span>
            </span>
          ) : null}
          <time className="truncate" dateTime={date.toISOString()} title={date.toLocaleString()}>
            {date.toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
          <Completion review={review} offline={offline} />
        </div>
      </div>
      {run.status.startsWith("commented_") ? (
        <Alert variant="warning">
          <AlertDescription>
            {run.detail ?? "Some comments have uncertain attribution."}
          </AlertDescription>
        </Alert>
      ) : null}
      <ReviewSummary summaries={comments.filter((item) => item.kind !== "inline")} />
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
      <div className="mx-auto flex max-w-[49rem] flex-col gap-2.5 px-4 py-3 @min-[40rem]/reader:px-8">
        <SaveError feedback={feedback} />
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">Overall feedback</span>
          <span
            className="mr-auto inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
            title="Feedback stays in BB and is never posted to GitHub"
          >
            <Icon name="Lock" className="size-3 shrink-0" aria-hidden />
            <span className="truncate">Private to you</span>
          </span>
          {dirty ? (
            <span className="truncate text-xs text-muted-foreground">Unsaved</span>
          ) : saved ? (
            <span className="flex shrink-0 items-center gap-1 text-xs text-success-foreground">
              <Icon name="Check" className="size-3.5" aria-hidden />
              Saved
            </span>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-2 @min-[45rem]/reader:flex-row @min-[45rem]/reader:items-start">
          <RatingField
            overall
            label="Overall feedback"
            rating={feedback.value.rating}
            note={feedback.value.note}
            options={reviewOptions}
            disabled={pending}
            onChange={(rating, note) => feedback.edit((prev) => ({ ...prev, rating, note }))}
          />
          <div className="ml-auto flex max-w-full shrink-0 items-center gap-1.5">
            <Button
              variant="ghost"
              tone="muted"
              size="icon-sm"
              className="max-md:size-11 pointer-coarse:size-11 aria-hidden:invisible"
              aria-label="Discard changes"
              aria-hidden={!dirty}
              disabled={!dirty || pending}
              onClick={feedback.reset}
            >
              <Icon name="RotateCcw" aria-hidden />
            </Button>
            {next && !clearing ? (
              <Button
                variant="ghost"
                tone="muted"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                disabled={!canSave}
                onClick={() => feedback.save(next)}
              >
                Save &amp; next <Icon name="ArrowRight" data-icon="inline-end" aria-hidden />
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
  anchor,
  findings,
}: ReviewOutline & {
  review: ReviewDetail;
  offline: boolean;
  refresh: () => Promise<void>;
  next: Navigation["next"];
}) {
  const feedback = useFeedback(review, refresh);
  const values = new Map(feedback.value.findings.map((item) => [findingKey(item), item]));
  const remaining = new Set(
    feedback.value.findings.filter((item) => item.rating || item.note).map(findingKey),
  );
  for (const item of findings) remaining.delete(findingKey(item));
  const rated = feedback.value.findings.filter(
    (item) => !remaining.has(findingKey(item)) && (item.rating || item.note.trim()),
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
        <div
          id={anchor}
          tabIndex={-1}
          className="mx-auto flex max-w-[49rem] min-w-0 flex-col outline-none gap-5 px-4 py-5 @min-[40rem]/reader:gap-6 @min-[40rem]/reader:px-8 @min-[40rem]/reader:pt-8 @min-[40rem]/reader:pb-12"
        >
          <ReviewOverview review={review} offline={offline} />
          {findings.length ? (
            <section aria-label="Findings" className="min-w-0 border-t border-border pt-5">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="truncate text-sm font-semibold">Findings</h3>
                <Badge variant="count">{findings.length}</Badge>
                {rated > 0 ? (
                  <span className="ml-auto truncate text-xs text-muted-foreground tabular-nums">
                    {rated} of {findings.length} with feedback
                  </span>
                ) : null}
              </div>
              <div>
                {findings.map((comment) => (
                  <FindingCard
                    id={findingAnchor(anchor, comment)}
                    key={findingAnchor(anchor, comment)}
                    comment={comment}
                    item={values.get(findingKey(comment))}
                    onChange={feedback.editFinding}
                    disabled={feedback.pending}
                  />
                ))}
              </div>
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
                    onChange={(rating, note) => feedback.editFinding({ ...item, rating, note })}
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
  const anchor = useId();
  const findings = useMemo(
    () => review?.comments.filter((item) => item.kind === "inline") ?? [],
    [review?.comments],
  );
  return (
    <section
      aria-label="Selected review"
      className="flex min-h-0 min-w-0 flex-1 flex-col @container/reader"
    >
      <Toolbar {...navigation} run={review?.run} anchor={anchor} findings={findings} />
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
        <ReviewForm
          review={review}
          offline={offline}
          refresh={query.refetch}
          next={afterSave}
          anchor={anchor}
          findings={findings}
        />
      ) : !query.error ? (
        <div
          aria-label="Loading review"
          aria-busy
          className="mx-auto flex w-full max-w-[49rem] flex-col gap-4 p-6"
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
