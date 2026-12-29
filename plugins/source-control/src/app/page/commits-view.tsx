/**
 * The Commits tab: the Change's commits, newest first, drawn as the thread
 * tab's commit rows are. A commit opens to its own files when the Change is
 * read from a checkout; a Change read only from GitHub links to the commit
 * there instead.
 */
import { UrlLink, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { memo, useEffect, useMemo, useRef, type ReactNode } from "react";
import type { Commit } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ReviewRevision } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { PatchesProblem } from "../file-cards.tsx";
import { absoluteTime, cx, shortAge, shortId } from "../format.ts";
import { CopyValue } from "../copy-value.tsx";
import { RelativeAge } from "../ui.tsx";
import { Rail } from "../workspace-lane.tsx";
import { FilesView } from "./files-view.tsx";
import { answerOf } from "./hooks.ts";
import { ReviewScroller } from "./review-bar.tsx";
import { scrollParent } from "./use-window.ts";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Card } from "@bb-plugins/ui/card";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";

/**
 * A commit's own changes as a revision: its parent to itself. The host reads
 * `<id>^` as git does.
 */
export function commitRevision(revision: ReviewRevision, commitId: string): ReviewRevision {
  return { head: commitId, base: `${commitId}^`, source: revision.source };
}

const CommitRow = memo(function CommitRow({
  commit,
  selected,
  last,
  onSelect,
}: {
  commit: Commit;
  selected: boolean;
  last: boolean;
  onSelect: (commitId: string) => void;
}) {
  return (
    <li
      className={cx(
        "group/commit flex min-w-0 items-center gap-1 pe-2",
        selected ? "bg-state-active" : "hover:bg-state-hover",
      )}
    >
      <button
        type="button"
        data-testid="sc-commit"
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(commit.id)}
        title={commit.subject || "No commit message"}
        className="flex min-w-0 flex-1 cursor-pointer items-stretch border-0 bg-transparent text-start text-[13px] leading-5 focus-visible:-outline-offset-2"
      >
        <Rail tone={commit.conflicted ? "conflicted" : "remote"} diamond={false} />
        <span
          className={cx(
            "flex min-w-0 flex-1 flex-col gap-1 py-2.5 pe-2",
            !last && "border-b border-solid border-border-hairline",
          )}
        >
          <span
            className={cx(
              "min-w-0 truncate text-foreground",
              selected ? "font-semibold" : "font-medium",
              !commit.subject && "font-normal text-muted-foreground italic",
            )}
          >
            {commit.subject || "No commit message"}
          </span>
          <span className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground tabular-nums">
            <span className="shrink-0 font-mono" title={commit.id} translate="no">
              {shortId(commit.id)}
            </span>
            {commit.createdAt ? (
              <>
                <span aria-hidden>·</span>
                <time
                  dateTime={commit.createdAt}
                  title={absoluteTime(commit.createdAt)}
                  className="shrink-0"
                >
                  <RelativeAge render={(now) => shortAge(commit.createdAt!, now)} />
                </time>
              </>
            ) : null}
            {commit.conflicted ? (
              <span className="min-w-0 truncate text-destructive-text">Conflicted</span>
            ) : null}
          </span>
        </span>
      </button>
      <CopyValue
        kind="commit hash"
        value={commit.id}
        className="pointer-fine:opacity-0 pointer-fine:group-hover/commit:opacity-100 pointer-fine:focus-visible:opacity-100"
      />
    </li>
  );
});

type CommitsRead = ReturnType<typeof useCommits>;

function useCommits(changeKey: ChangeKey, revision: ReviewRevision) {
  return answerOf(
    useRpcQuery({
      contract: sourceControlContract,
      method: "changeCommits",
      input: { key: changeKey, revision },
    }),
  );
}

/** Four commits' rows, each its subject over its id and age. */
function CommitsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading commits…">
      {["w-2/3", "w-1/2", "w-3/5", "w-2/5"].map((width) => (
        <div
          key={width}
          className="flex h-[61px] flex-col justify-center gap-2 border-b border-solid border-border-hairline ps-10 last:h-15 last:border-b-0"
        >
          <Skeleton className={cx("h-3", width)} />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

function CommitList({
  read: { answer, failure, retry },
  selected,
  onCommit,
}: {
  read: CommitsRead;
  selected: string | null;
  onCommit: (commitId: string) => void;
}) {
  if (!answer)
    return failure === null ? (
      <CommitsSkeleton />
    ) : (
      <PatchesProblem text={failure} onRetry={retry} />
    );
  if (answer.commits.length === 0)
    return <EmptyState className="mx-3 my-3" messageClassName="m-0" message="No commits yet." />;
  return (
    <ul className="m-0 list-none p-0" aria-label="Commits">
      {answer.commits.map((entry, index) => (
        <CommitRow
          key={entry.id}
          commit={entry}
          selected={entry.id === selected}
          last={index === answer.commits.length - 1 && !answer.more}
          onSelect={onCommit}
        />
      ))}
      {answer.more ? (
        <li className="border-t border-solid border-border-hairline ps-10 pe-3 py-2 text-xs leading-4 text-muted-foreground">
          Older commits not shown
        </li>
      ) : null}
    </ul>
  );
}

function OnGitHub({ url, commit }: { url: string | null; commit: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3" data-testid="sc-commit-elsewhere">
      {url ? (
        <Button
          variant="outline"
          size="sm"
          asChild
          className="gap-2 pointer-coarse:min-h-11 @max-md:w-full"
        >
          <UrlLink href={`${url}/commits/${commit}`}>
            Open {shortId(commit)} on GitHub
            <Icon name="ArrowUpRight" aria-hidden />
          </UrlLink>
        </Button>
      ) : (
        <p className="m-0 text-xs leading-5 text-muted-foreground">
          This commit’s files are only available on GitHub.
        </p>
      )}
    </div>
  );
}

function CommitCard({
  read: { answer, failure },
  missing,
  children,
}: {
  read: CommitsRead;
  missing: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col gap-3">
      {!answer && failure === null ? <Skeleton className="h-5 w-36" /> : null}
      {answer?.commits.length ? (
        <h2 className="m-0 flex items-center gap-2 text-sm font-semibold">
          Commit history{" "}
          <Badge variant="count">
            {answer.commits.length}
            {answer.more ? "+" : ""}
          </Badge>
        </h2>
      ) : null}
      <Card size="flush" className="min-w-0 overflow-clip">
        {children}
      </Card>
      {missing ? (
        <output className="text-xs text-muted-foreground">
          This commit is no longer in the list.
        </output>
      ) : null}
    </div>
  );
}

export function CommitsView({
  changeKey,
  revision,
  commit,
  path,
  line,
  url,
  bar,
  wide,
  onCommit,
  onPath,
}: {
  changeKey: ChangeKey;
  revision: ReviewRevision;
  commit: string | null;
  path: string | null;
  line: number | null;
  /** The pull request's page, for a commit bb cannot read from a checkout. */
  url: string | null;
  bar?: ReactNode;
  wide: boolean;
  onCommit: (commitId: string) => void;
  onPath: (path: string) => void;
}) {
  const read = useCommits(changeKey, revision);
  const commits = read.answer?.commits;
  const selected = commit && commits?.some((entry) => entry.id === commit) ? commit : null;
  const at = useMemo(
    () => (selected && revision.source.kind === "host" ? commitRevision(revision, selected) : null),
    [revision, selected],
  );

  const card = (
    <CommitCard read={read} missing={Boolean(commits && commit && !selected)}>
      <CommitList read={read} selected={selected} onCommit={onCommit} />
    </CommitCard>
  );
  const elsewhere = selected && !at ? <OnGitHub url={url} commit={selected} /> : null;
  // A narrow column puts the picked commit's files (or its GitHub link) under the whole list, out
  // of sight on a phone: scroll only this column's own scroller so bb's outer shell never shifts.
  const detail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (wide || !selected) return;
    const target = detail.current;
    const box = target ? scrollParent(target) : null;
    if (!target || !box) return;
    const offset = target.getBoundingClientRect().top - box.getBoundingClientRect().top;
    box.scrollTo({ top: Math.max(0, box.scrollTop + offset - 8) });
  }, [wide, selected]);
  const marker = wide ? null : <div ref={detail} aria-hidden className="scroll-mt-2" />;

  if (at)
    return (
      <div className={cx("flex min-h-0 min-w-0 flex-1", !wide && "flex-col")}>
        {wide ? (
          <aside className="flex w-80 shrink-0 flex-col gap-3 overflow-y-auto overscroll-contain border-e border-solid border-border-hairline p-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {card}
          </aside>
        ) : null}
        <FilesView
          key={at.head}
          changeKey={changeKey}
          revision={at}
          path={path}
          line={line}
          onPath={onPath}
          showTree={false}
          bar={bar}
          lead={
            wide ? null : (
              <>
                {card}
                {marker}
              </>
            )
          }
        />
      </div>
    );
  return (
    <ReviewScroller
      bar={bar}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      contentClassName="mx-auto flex max-w-3xl min-w-0 flex-col gap-4 px-4 pt-4 @3xl:px-6 @3xl:pt-6"
    >
      {card}
      {marker}
      {elsewhere}
    </ReviewScroller>
  );
}
