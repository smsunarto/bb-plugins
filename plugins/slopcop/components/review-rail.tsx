import { memo, type ReactNode } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { findingKey, type FindingFeedback, type ReviewDetail } from "../lib/feedback-contract";
import { findingAnchor, jumpTo, type ReviewOutline } from "./finding-menu";
import { Author, PriorityGlyph, Progress } from "./glyphs";
import { findingLocation, RatingGlyph, splitTags } from "./review-comment";

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex h-7 min-w-0 items-center gap-3">
      <dt className="w-14 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center gap-1.5">{children}</dd>
    </div>
  );
}

const day = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const OutlineRow = memo(function OutlineRow({
  target,
  comment,
  rating,
}: {
  target: string;
  comment: ReviewOutline["findings"][number];
  rating: FindingFeedback["rating"];
}) {
  const location = findingLocation(comment);
  return (
    <li>
      <Button
        type="button"
        variant="ghost"
        tone="muted"
        size="xs"
        className="h-7 w-full justify-start gap-2 px-2 font-normal"
        onClick={() => jumpTo(target)}
      >
        <PriorityGlyph priority={splitTags(comment).priority} />
        <span className="min-w-0 flex-1 truncate text-left" title={location}>
          {location.split("/").pop()}
        </span>
        {rating ? <RatingGlyph rating={rating} /> : null}
      </Button>
    </li>
  );
});

/** What a wide pane shows beside the review: the facts about it, then a way to every finding. */
export function ReviewRail({
  run,
  status,
  anchor,
  findings,
  ratings,
  done,
}: ReviewOutline & {
  run: ReviewDetail["run"];
  status: ReactNode;
  ratings: Map<string, FindingFeedback>;
  done: number;
}) {
  const date = new Date(run.startedAt);
  return (
    <aside
      aria-label="Review details"
      className="flex w-60 shrink-0 flex-col gap-6 overflow-y-auto overscroll-contain py-6 pr-4 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <section aria-label="Properties">
        <div className="flex h-7 min-w-0 items-center gap-2 px-2">
          <h3 className="truncate font-medium text-muted-foreground">Properties</h3>
          <span className="ml-auto flex min-w-0">{status}</span>
        </div>
        <dl className="flex flex-col px-2">
          {run.prAuthor ? (
            <Property label="Author">
              <Author login={run.prAuthor} className="size-4" />
              <span className="truncate" title={run.prAuthor}>
                {run.prAuthor}
              </span>
            </Property>
          ) : null}
          <Property label="Rule">
            <span className="truncate" title={run.ruleName}>
              {run.ruleName}
            </span>
          </Property>
          <Property label="Mode">
            {run.mode === "shadow" ? (
              <span className="truncate text-timeline-accent" title="Not posted to GitHub">
                Shadow
              </span>
            ) : (
              "Live"
            )}
          </Property>
          {run.headSha ? (
            <Property label="Commit">
              <UrlLink
                href={`https://github.com/${run.repo}/commit/${run.headSha}`}
                title={`${run.headSha} on GitHub`}
                className="truncate rounded-sm font-mono outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {run.headSha.slice(0, 8)}
              </UrlLink>
            </Property>
          ) : null}
          <Property label="Date">
            <time className="truncate" dateTime={date.toISOString()} title={date.toLocaleString()}>
              {day.format(date)}
            </time>
          </Property>
        </dl>
      </section>
      {findings.length ? (
        <nav aria-label="Findings">
          <div className="flex h-7 min-w-0 items-center gap-2 px-2">
            <h3 className="truncate font-medium text-muted-foreground">Findings</h3>
            <span className="ml-auto">
              <Progress done={done} total={findings.length} />
            </span>
          </div>
          <ul className="flex min-w-0 flex-col">
            {findings.map((comment) => {
              const target = findingAnchor(anchor, comment);
              return (
                <OutlineRow
                  key={target}
                  target={target}
                  comment={comment}
                  rating={ratings.get(findingKey(comment))?.rating ?? null}
                />
              );
            })}
          </ul>
        </nav>
      ) : null}
    </aside>
  );
}
