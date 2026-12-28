import { memo, useId, useMemo, type ReactNode } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useRealtimeConnectionState,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { Icon } from "@bb-plugins/ui/icon";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { feedbackContract, findingKey, type ReviewDetail } from "../lib/feedback-contract";
import { FindingMenu, findingAnchor, type ReviewOutline } from "./finding-menu";
import { Author, Hint, Progress } from "./glyphs";
import {
  FindingCard,
  FindingRating,
  NoteButton,
  NoteField,
  RatingToggle,
  reviewOptions,
  useNote,
} from "./review-comment";
import { CommentBody, CommentLink, splitSummary } from "./review-markdown";
import { ReviewRail } from "./review-rail";
import { useFeedback } from "./use-feedback";
import { useOnline } from "./use-online";

type Navigation = {
  position: { at: number; total: number } | null;
  back: (() => void) | null;
  previous: (() => void) | null;
  next: (() => void) | null;
};

const ICON_BUTTON = "max-md:size-11 pointer-coarse:size-11";
const SCROLL =
  "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
const COLUMN = "mx-auto w-full max-w-[46rem] min-w-0 px-4 @min-[40rem]/reader:px-8";

function Toolbar({
  back,
  previous,
  next,
  review,
  position,
  children,
}: Navigation & { review?: ReviewDetail; children?: ReactNode }) {
  const navigate = useBbNavigate();
  const run = review?.run;
  const thread = run?.threadId;
  // Open the review itself where GitHub has one, or else its pull request.
  const link =
    review?.comments.find((item) => item.kind !== "inline" && item.url)?.url ??
    (run ? `https://github.com/${run.repo}/pull/${run.prNumber}` : null);
  return (
    <header className="flex h-12 min-w-0 shrink-0 items-center gap-1 border-b border-border px-2 max-md:h-14 pointer-coarse:h-14 @min-[40rem]/reader:pl-4">
      {back ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Back to reviews"
          onClick={back}
          className={ICON_BUTTON}
        >
          <Icon name="ArrowLeft" aria-hidden />
        </Button>
      ) : null}
      {run && link ? (
        <Button
          variant="ghost"
          size="sm"
          asChild
          className="min-w-11 shrink gap-1.5 px-2 font-normal max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <UrlLink href={link} title={`${run.repo}#${run.prNumber} on GitHub`}>
            <Icon
              name="GitPullRequest"
              aria-hidden
              className="size-3.5 text-muted-foreground @max-[28rem]/reader:hidden"
            />
            <span className="truncate text-muted-foreground @max-[40rem]/reader:hidden">
              {run.repo.split("/")[0]}
            </span>
            <span aria-hidden className="text-muted-foreground @max-[40rem]/reader:hidden">
              /
            </span>
            <span className="truncate font-medium">{run.repo.split("/").pop()}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">#{run.prNumber}</span>
            <Icon
              name="ArrowUpRight"
              aria-hidden
              className="size-3.5 text-muted-foreground @max-[28rem]/reader:hidden"
            />
          </UrlLink>
        </Button>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center">
        {children}
        {thread ? (
          <Hint label="Open review thread">
            <Button
              variant="ghost"
              tone="muted"
              size="icon-sm"
              onClick={() => navigate.toThread(thread)}
              className={ICON_BUTTON}
              aria-label="Open review thread"
            >
              <Icon name="MessageSquare" aria-hidden />
            </Button>
          </Hint>
        ) : null}
        {position ? (
          <span className="mx-2 text-xs whitespace-nowrap tabular-nums @max-[36rem]/reader:hidden">
            {position.at.toLocaleString()}
            <span className="text-muted-foreground"> / {position.total.toLocaleString()}</span>
          </span>
        ) : null}
        <Hint label="Previous review" keys="K">
          <Button
            variant="ghost"
            tone="muted"
            size="icon-sm"
            aria-label="Previous review"
            className={ICON_BUTTON}
            aria-keyshortcuts="k"
            disabled={!previous}
            onClick={previous ?? undefined}
          >
            <Icon name="ChevronUp" aria-hidden />
          </Button>
        </Hint>
        <Hint label="Next review" keys="J">
          <Button
            variant="ghost"
            tone="muted"
            size="icon-sm"
            aria-label="Next review"
            className={ICON_BUTTON}
            aria-keyshortcuts="j"
            disabled={!next}
            onClick={next ?? undefined}
          >
            <Icon name="ChevronDown" aria-hidden />
          </Button>
        </Hint>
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
  const online = useOnline();
  const connecting = useRealtimeConnectionState() === "connecting" && online;
  if (!missing.length) return null;
  // The full review is asked for once bb first connects; until then the excerpt may not be all.
  const awaited = canRecover && connecting && !completion.data && !completion.error;
  return (
    <output className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {completion.isFetching || awaited ? (
        <>
          <Spinner className="size-3" />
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
              className="px-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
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

function RerunGuide({ text }: { text: string }) {
  return (
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="plain"
          size="xs"
          className="group/guide -ml-0.5 gap-1 px-0.5 font-normal max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <Icon
            name="ChevronRight"
            aria-hidden
            className="size-3.5 transition-transform duration-150 group-data-[state=open]/guide:rotate-90 motion-reduce:transition-none"
          />
          How to request another pass
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2 pl-4.5 text-muted-foreground">
        <CommentBody text={text} compact />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ReviewSummary({ summaries }: { summaries: ReviewDetail["comments"] }) {
  if (!summaries.length) return null;
  return (
    <section aria-label="Summary" className="flex min-w-0 flex-col gap-5">
      {summaries.map((item, index) => {
        const { text, instructions } = splitSummary(item.body ?? item.bodyExcerpt);
        return (
          <div key={item.url ?? item.githubId ?? "shadow"} className="flex min-w-0 flex-col gap-2">
            {summaries.length > 1 ? (
              <div className="flex h-8 items-center gap-1 text-xs text-muted-foreground">
                {item.kind === "reply" ? "Reply" : `Comment ${index + 1}`}
                <CommentLink url={item.url} />
              </div>
            ) : null}
            <CommentBody text={text} excerpt={item.body === null} />
            {instructions ? <RerunGuide text={instructions} /> : null}
          </div>
        );
      })}
    </section>
  );
}

const day = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** The rail's facts on one line, for a pane without room for the rail. */
function Facts({ run, status }: { run: ReviewDetail["run"]; status: ReactNode }) {
  const date = new Date(run.startedAt);
  return (
    <div className="flex h-5 min-w-0 items-center gap-3 text-xs max-md:h-11 pointer-coarse:h-11 text-muted-foreground">
      {run.prAuthor ? (
        <span className="flex min-w-0 items-center gap-1.5" title={run.prAuthor}>
          <Author login={run.prAuthor} className="size-4" />
          <span className="truncate">{run.prAuthor}</span>
        </span>
      ) : null}
      {run.mode === "shadow" ? (
        <span className="shrink-0 text-timeline-accent" title="Not posted to GitHub">
          Shadow
        </span>
      ) : null}
      <span className="truncate @max-[32rem]/reader:hidden" title={run.ruleName}>
        {run.ruleName}
      </span>
      <time
        className="truncate tabular-nums"
        dateTime={date.toISOString()}
        title={date.toLocaleString()}
      >
        {day.format(date)}
      </time>
      <span className="ml-auto flex shrink-0">{status}</span>
    </div>
  );
}

const ReviewOverview = memo(function ReviewOverview({
  review,
  offline,
  facts,
}: {
  review: ReviewDetail;
  offline: boolean;
  facts: boolean;
}) {
  const { run, comments } = review;
  const title = run.prTitle || `Pull request #${run.prNumber}`;
  return (
    <>
      <div className="flex min-w-0 flex-col gap-2.5 max-md:gap-0 pointer-coarse:gap-0">
        <h2
          className="truncate text-lg font-semibold tracking-tight @min-[68rem]/reader:text-xl"
          title={title}
        >
          {title}
        </h2>
        {facts ? (
          <Facts run={run} status={<Completion review={review} offline={offline} />} />
        ) : null}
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
        <Alert variant="warning" className="m-2 w-auto">
          <AlertDescription>
            <p>
              Feedback changed on another device. Keep this draft to edit it before replacing the
              saved version.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                onClick={feedback.reset}
              >
                Load saved
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                onClick={feedback.keepDraft}
              >
                Keep draft
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : error ? (
        <p className="px-3.5 pt-3 text-xs text-destructive-text" role="alert">
          {error.code === "invalid"
            ? error.message
            : "Feedback could not be saved. Your draft is still here."}
        </p>
      ) : null}
    </>
  );
}

const SAVE_KEYS = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ ↵" : "Ctrl ↵";

type SaveProps = {
  feedback: ReturnType<typeof useFeedback>;
  next: Navigation["next"];
  offline: boolean;
};

function SaveActions({ feedback, next, offline }: SaveProps) {
  const { pending, conflict, saved, clearing } = feedback;
  const canSave = !pending && !conflict && !offline;
  const save = clearing ? "Remove feedback" : saved ? "Save changes" : "Save feedback";
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 @max-[30rem]/rating:w-full">
      <span className="mr-auto pl-2 text-xs text-muted-foreground @min-[30rem]/rating:mr-1 @min-[30rem]/rating:@max-[42rem]/rating:sr-only">
        Unsaved
      </span>
      <Hint label="Discard changes">
        <Button
          variant="ghost"
          tone="muted"
          size="icon-sm"
          className={`size-7 ${ICON_BUTTON}`}
          aria-label="Discard changes"
          disabled={pending}
          onClick={feedback.reset}
        >
          <Icon name="RotateCcw" className="size-3.5" aria-hidden />
        </Button>
      </Hint>
      {next && !clearing ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2.5 text-xs max-md:h-11 pointer-coarse:h-11"
          disabled={!canSave}
          onClick={() => feedback.save(next)}
        >
          Save &amp; next
        </Button>
      ) : null}
      <Hint label={save} keys={SAVE_KEYS}>
        <Button
          size="sm"
          className="h-7 min-w-14 px-2.5 text-xs max-md:h-11 pointer-coarse:h-11"
          variant={clearing ? "destructive" : "default"}
          disabled={!canSave}
          aria-label={save}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          onClick={() => feedback.save()}
        >
          {pending ? <Spinner /> : clearing ? "Remove" : "Save"}
        </Button>
      </Hint>
    </div>
  );
}

/** The answer for the whole review. Its actions appear once there is something to save. */
function FeedbackBar({ feedback, next, offline }: SaveProps) {
  const { pending, dirty, saved, value } = feedback;
  const note = useNote("Overall feedback", value.note);
  return (
    <footer className={`${COLUMN} shrink-0 pb-4 max-md:px-2 max-md:pb-2`}>
      <div
        className={`flex max-h-[45vh] flex-col rounded-lg border border-border bg-surface-raised-solid shadow-md @container/rating ${SCROLL}`}
      >
        <SaveError feedback={feedback} />
        {note.open ? (
          <NoteField
            note={note}
            placeholder="What should SlopCop do differently?"
            disabled={pending}
            onChange={(text) => feedback.edit((prev) => ({ ...prev, note: text }))}
          />
        ) : null}
        <div className="flex min-w-0 flex-wrap items-center gap-1 p-1.5">
          <span
            aria-hidden
            className="mr-1 border-r border-border py-1 pr-2.5 pl-2 text-xs text-muted-foreground @max-[32rem]/rating:hidden"
          >
            Overall
          </span>
          <RatingToggle
            label="Overall feedback"
            options={reviewOptions}
            rating={value.rating}
            disabled={pending}
            iconClassName="@max-[42rem]/rating:hidden"
            onChange={(rating) => feedback.edit((prev) => ({ ...prev, rating }))}
          />
          <NoteButton note={note} labelClassName="@max-[42rem]/rating:hidden" />
          {dirty ? (
            <SaveActions feedback={feedback} next={next} offline={offline} />
          ) : (
            <span
              className="ml-auto flex min-w-0 items-center gap-1.5 pr-2 text-xs text-muted-foreground @max-[26rem]/rating:hidden"
              title="Feedback stays in BB and is never posted to GitHub"
            >
              {saved ? (
                <>
                  <Icon name="Check" className="size-3.5 text-success-foreground" aria-hidden />
                  <span className="truncate">Saved</span>
                </>
              ) : (
                <>
                  <Icon name="Lock" className="size-3" aria-hidden />
                  <span className="truncate @max-[28rem]/rating:hidden">Private to you</span>
                </>
              )}
            </span>
          )}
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
  rail,
}: ReviewOutline & {
  review: ReviewDetail;
  offline: boolean;
  refresh: () => Promise<void>;
  next: Navigation["next"];
  rail: boolean;
}) {
  const feedback = useFeedback(review, refresh);
  const values = new Map(feedback.value.findings.map((item) => [findingKey(item), item]));
  const remaining = new Set(
    feedback.value.findings.filter((item) => item.rating || item.note).map(findingKey),
  );
  for (const item of findings) remaining.delete(findingKey(item));
  const done = feedback.value.findings.filter(
    (item) => !remaining.has(findingKey(item)) && (item.rating || item.note.trim()),
  ).length;
  return (
    <form
      onSubmit={(event) => event.preventDefault()}
      aria-label="Review feedback"
      className="flex min-h-0 flex-1"
      onKeyDownCapture={(event) => {
        if (!isNonImeKey(event, "Enter") || !(event.ctrlKey || event.metaKey)) return;
        event.stopPropagation();
        event.preventDefault();
        if (!feedback.conflict && !offline && !feedback.clearing) void feedback.save();
      }}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={`min-h-0 flex-1 ${SCROLL}`}>
          <div
            id={anchor}
            tabIndex={-1}
            className={`${COLUMN} flex flex-col gap-6 py-6 outline-none max-md:gap-5 @min-[40rem]/reader:pt-8`}
          >
            <ReviewOverview review={review} offline={offline} facts={!rail} />
            {findings.length ? (
              <section aria-label="Findings" className="flex min-w-0 flex-col gap-3">
                <div className="flex h-7 min-w-0 items-center gap-2.5">
                  <h3 className="truncate text-sm font-semibold">Findings</h3>
                  {rail ? (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {findings.length}
                    </span>
                  ) : (
                    <Progress done={done} total={findings.length} />
                  )}
                </div>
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
                    <FindingRating
                      label={`Removed finding ${id}`}
                      rating={item.rating}
                      note={item.note}
                      disabled={feedback.pending}
                      onChange={(rating, note) => feedback.editFinding({ ...item, rating, note })}
                    />
                  </AlertDescription>
                </Alert>
              );
            })}
          </div>
        </div>
        <FeedbackBar feedback={feedback} next={next} offline={offline} />
      </div>
      {rail ? (
        <ReviewRail
          run={review.run}
          status={<Completion review={review} offline={offline} />}
          anchor={anchor}
          findings={findings}
          ratings={values}
          done={done}
        />
      ) : null}
    </form>
  );
}

function ReaderSkeleton() {
  return (
    <DelayedLoading>
      <div aria-label="Loading review" aria-busy className={`${COLUMN} flex flex-col gap-4 py-8`}>
        <Skeleton className="h-6 w-3/4" />
        <Skeleton className="mt-3 h-3 w-full" />
        <Skeleton className="h-3 w-11/12" />
        <Skeleton className="h-3 w-3/5" />
        <Skeleton className="mt-6 h-32 rounded-lg" />
        <Skeleton className="h-32 rounded-lg" />
      </div>
    </DelayedLoading>
  );
}

/** The reader before the queue says which review to open. */
export function ReaderPlaceholder() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col @container/reader">
      <div className="h-12 shrink-0 border-b border-border max-md:h-14 pointer-coarse:h-14" />
      <ReaderSkeleton />
    </div>
  );
}

export function ReviewReader({
  runId,
  offline,
  afterSave,
  rail,
  ...navigation
}: Navigation & {
  runId: string;
  offline: boolean;
  afterSave: Navigation["next"];
  /** Room for the properties rail, which also lists the findings. */
  rail: boolean;
}) {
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
      <Toolbar {...navigation} review={review}>
        {rail ? null : <FindingMenu anchor={anchor} findings={findings} />}
      </Toolbar>
      {query.error ? (
        <div role="alert" className="flex items-center gap-3 px-4 py-3 text-sm text-warning-text">
          <p>
            {review
              ? "This review could not refresh. Showing the last saved version."
              : "Could not load this review."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={query.refetch}
          >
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
          rail={rail}
        />
      ) : !query.error ? (
        <ReaderSkeleton />
      ) : null}
    </section>
  );
}
