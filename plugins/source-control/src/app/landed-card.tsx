/**
 * The Merged card an agent puts in its reply once its work merged or reached
 * the default branch: `::source-control-landed{prs="…" commits="…" account="…"}`,
 * and the same card under its pre-cutover name `::code-review-landed`. It
 * lists each pull request and commit as GitHub reports it now and settles
 * the thread with bb's own Archive. Ported from
 * `plugins/code-review/src/app/landed-embed.tsx`.
 */
import {
  UrlLink,
  experimental_Icon as Icon,
  experimental_useThread as useThread,
  type ExperimentalThread,
  experimental_useThreadActions as useThreadActions,
  useRpc,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { PullRequestLink } from "./open-pull-request.tsx";
import { useSeen } from "./chat-card.tsx";
import { useSurfaceActive } from "./surface-active.ts";
import {
  canStillLand,
  commitKey,
  notLanded,
  parseLandedAttributes,
  prKey,
  prUrl,
  landedCommit,
  sameRef,
  type CommitRef,
  type Landed,
  type LandedListed,
  type PrRef,
} from "../core/watch.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cx } from "./format.ts";
import {
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  Pending,
  RETRY_ROW_CLASS,
  RetryButton,
  SourceControlTooltips,
} from "./ui.tsx";

/** bb's own Archive, which the sidebar calls Settle. */
const ARCHIVE_KEYS = ["bb--core/archive"];

/**
 * Origin plugins whose root threads stay open, as gtd-sidebar's lib/long-lived
 * lists them: the card offers no Settle there. Child threads with the same
 * origin (such as Captain crew) are not long-lived and keep Settle.
 */
const LONG_LIVED_ORIGIN_PLUGIN_IDS: ReadonlySet<string> = new Set(["captain"]);
const LONG_LIVED_REASON = "Captain threads stay open";

function isLongLivedThread(
  thread: Pick<ExperimentalThread, "originPluginId" | "parentThreadId">,
): boolean {
  const origin = thread.originPluginId;
  return (
    origin != null && LONG_LIVED_ORIGIN_PLUGIN_IDS.has(origin) && thread.parentThreadId === null
  );
}

const PR_ICONS = { merged: "GitMerge", open: "GitPullRequest", closed: "GitPullRequestClosed" };
/** The theme's merged colour, for what merged or reached the default branch. */
const MERGED_TONE = "text-(--pr-merged)";
const POLL_MS = 60_000;

export function LandedDirective({ attributes, source, message }: PluginMessageDirectiveProps) {
  const target = parseLandedAttributes(attributes);
  if (!target)
    return (
      // The prose's size, not the timeline's larger code style: it is a note, not content.
      <code
        data-bb-plugin="source-control"
        data-testid="sc-landed-invalid"
        className="font-mono text-xs leading-4 break-all text-muted-foreground"
      >
        {source}
      </code>
    );
  return (
    <SourceControlTooltips>
      <LandedCard target={target} threadId={message.threadId} />
    </SourceControlTooltips>
  );
}

type Read =
  | { state: "loading" }
  | { state: "ready"; landed: Landed }
  | { state: "failed"; message: string };

/** GitHub's read of the card's list, again each minute while something can still land. */
function useLanded(target: LandedListed, threadId: string, active: boolean) {
  const rpc = useRpc<typeof sourceControlContract>();
  const [read, setRead] = useState<Read>({ state: "loading" });
  // A hand-written card names no account: the server reads it as the thread's own host can.
  const input = JSON.stringify(target.account === null ? { ...target, threadId } : target);
  const [attempt, setAttempt] = useState(0);
  // A retry is a new request for the same target, so the effect reruns on it.
  const request = useMemo(() => ({ input, attempt }), [input, attempt]);
  const settledRef = useRef<{ input: string; settled: boolean }>({ input, settled: false });
  useEffect(() => {
    if (settledRef.current.input !== request.input) {
      settledRef.current = { input: request.input, settled: false };
    }
    if (!active) return;
    if (settledRef.current.settled && request.attempt === 0) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const answer = await rpc.call(
          "landedCard",
          JSON.parse(request.input) as LandedListed & { threadId?: string },
        );
        if (!live) return;
        if (answer.ok) {
          setRead({ state: "ready", landed: answer.landed });
          const still = canStillLand(answer.landed);
          settledRef.current = { input: request.input, settled: !still };
          if (still) timer = setTimeout(load, POLL_MS);
          return;
        }
        setRead((before) =>
          before.state === "ready" ? before : { state: "failed", message: answer.message },
        );
        if (answer.away) timer = setTimeout(load, POLL_MS);
      } catch (error) {
        if (live)
          setRead((before) =>
            before.state === "ready"
              ? before
              : {
                  state: "failed",
                  message: error instanceof Error ? error.message : String(error),
                },
          );
      }
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [rpc, request, active]);
  const retry = useCallback(() => {
    setRead((before) => (before.state === "ready" ? before : { state: "loading" }));
    settledRef.current = { input, settled: false };
    setAttempt((n) => n + 1);
  }, [input]);
  return { read, retry };
}

function LandedCard({ target, threadId }: { target: LandedListed; threadId: string }) {
  const root = useRef<HTMLElement>(null);
  const visible = useSeen(root);
  const active = useSurfaceActive(visible);
  const { read, retry } = useLanded(target, threadId, active);
  const data = read.state === "ready" ? read.landed : undefined;
  const look = landedLook(read, target.prs.length + target.commits.length);
  return (
    <section
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-landed-card"
      aria-label="Merged work"
      className="my-3 w-full max-w-[576px] overflow-hidden rounded-lg border border-solid border-border bg-background text-xs leading-4 text-foreground"
    >
      <div className="flex items-start gap-2 p-3 pb-2">
        <Icon name={look.icon} className={cx("size-4 shrink-0", look.iconTone)} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="whitespace-nowrap">Source Control</span>
            <span aria-live="polite" className={cx("whitespace-nowrap", look.textTone)}>
              {look.status ?? <Skeleton aria-label="Checking" className="h-4 w-14" />}
            </span>
          </div>
          <h3 className="m-0 mt-1 truncate text-xs font-medium">
            {[counted(target.prs.length, "pull request"), counted(target.commits.length, "commit")]
              .filter(Boolean)
              .join(" · ")}
          </h3>
        </div>
      </div>
      <ul className="m-0 list-none px-1 py-2">
        {target.prs.map((ref) => (
          <PrRow
            key={prKey(ref)}
            threadId={threadId}
            refValue={ref}
            read={data?.prs.find((pr) => sameRef(pr.ref, ref))}
          />
        ))}
        {target.commits.map((ref) => (
          <CommitRow
            key={commitKey(ref)}
            refValue={ref}
            read={data && landedCommit(data.commits, ref)}
          />
        ))}
      </ul>
      {read.state === "failed" ? (
        <Alert variant="warning" className="mx-3 my-2 w-auto">
          <AlertDescription className={cx("flex min-w-0 items-center gap-2", RETRY_ROW_CLASS)}>
            <span className="min-w-0 flex-1">{failedText(read.message)}</span>
            <RetryButton pending={false} onClick={retry} name="Retry checking merged work" />
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="px-3 pt-1 pb-3">
        <SettleButton threadId={threadId} check={read.state} />
      </div>
    </section>
  );
}

/** The card's status word, glyph and tones: a failed read warns rather than looking settled. */
function landedLook(read: Read, total: number) {
  if (read.state === "failed")
    return {
      status: "Couldn't check",
      icon: "AlertTriangle",
      iconTone: "text-warning",
      textTone: "text-warning-text",
    };
  if (read.state !== "ready")
    return {
      status: null,
      icon: "Circle",
      iconTone: "text-muted-foreground",
      textTone: "",
    };
  const done = total - notLanded(read.landed).length;
  return done === total
    ? { status: "Merged", icon: "GitMerge", iconTone: MERGED_TONE, textTone: MERGED_TONE }
    : {
        status: `${done} of ${total} merged`,
        icon: "GitMerge",
        iconTone: "text-muted-foreground",
        textTone: "",
      };
}

/** The failed read, with the step that fixes the common case: no GitHub account can see the repository. */
function failedText(message: string): string {
  if (message.startsWith("No signed-in GitHub account can see"))
    return `${message} Sign in with gh auth login on a host with access, then retry.`;
  return message;
}

/** `1 commit`, `2 commits`; empty for none. */
function counted(count: number, noun: string): string {
  if (count === 0) return "";
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function PrRow({
  threadId,
  refValue,
  read,
}: {
  threadId: string;
  refValue: PrRef;
  read?: Landed["prs"][number];
}) {
  const label = read?.title ?? prKey(refValue);
  return (
    <li>
      <Item asChild size="row" className={cx("min-w-0 no-underline", COARSE_ROW_CLASS)}>
        <PullRequestLink threadId={threadId} href={read?.url ?? prUrl(refValue)}>
          <Icon
            name={read ? PR_ICONS[read.state] : "GitPullRequest"}
            className={`size-3 shrink-0 ${read?.state === "merged" ? MERGED_TONE : "text-muted-foreground"}`}
            aria-label={read?.state ?? "pull request"}
          />
          <span className="min-w-0 flex-1 truncate" title={label}>
            {label}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            #{refValue.number}
          </span>
        </PullRequestLink>
      </Item>
    </li>
  );
}

function CommitRow({ refValue, read }: { refValue: CommitRef; read?: Landed["commits"][number] }) {
  const label = read?.headline ?? commitKey(refValue);
  return (
    <li>
      <Item asChild size="row" className={cx("min-w-0 no-underline", COARSE_ROW_CLASS)}>
        <UrlLink
          href={
            read?.url ??
            `https://github.com/${refValue.owner}/${refValue.repo}/commit/${refValue.sha}`
          }
        >
          <Icon
            name="GitBranch"
            className={`size-3 shrink-0 ${read?.landed ? MERGED_TONE : "text-muted-foreground"}`}
            aria-label={
              read ? (read.landed ? `on ${read.branch}` : `not on ${read.branch}`) : "commit"
            }
          />
          <span className="min-w-0 flex-1 truncate" title={label}>
            {label}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {(read?.ref.sha ?? refValue.sha).slice(0, 7)}
          </span>
        </UrlLink>
      </Item>
    </li>
  );
}

/**
 * Settles the thread with bb's own Archive, so its confirmation, split-pane
 * cleanup and Undo toast all apply. bb reads this one thread, from the
 * sidebar when it holds it and once from the server otherwise, and keeps it
 * current, so an archive or its Undo flips the button.
 */
const SettleButton = memo(function SettleButton({
  threadId,
  check,
}: {
  threadId: string;
  check: Read["state"];
}) {
  const resolved = useThread(threadId).thread;
  if (resolved && resolved.archivedAt === null && isLongLivedThread(resolved))
    return <StaysOpenButton />;
  // Nothing to settle on yet: the plain, disabled button below until the check has ended.
  if (resolved && resolved.archivedAt === null && check !== "loading")
    return <ArchiveButton threadId={threadId} unverified={check === "failed"} />;
  const settled = resolved !== null && resolved.archivedAt !== null;
  return (
    <CompactButton
      size="sm"
      variant="outline"
      className={cx("w-full gap-1", COARSE_TARGET_CLASS)}
      disabled
    >
      {settled ? "Settled" : "Settle thread"}
      {settled ? <Icon name="Check" className="size-3" aria-hidden /> : null}
    </CompactButton>
  );
});

/** A Captain thread stays open: Settle shows, disabled, with the reason under it. */
function StaysOpenButton() {
  const reasonId = useId();
  return (
    <div className="flex flex-col gap-1">
      <CompactButton
        size="sm"
        variant="outline"
        data-testid="sc-landed-settle"
        aria-describedby={reasonId}
        className={cx("w-full gap-1", COARSE_TARGET_CLASS)}
        disabled
      >
        Settle thread
      </CompactButton>
      <p id={reasonId} className="text-center text-[11px] text-muted-foreground">
        {LONG_LIVED_REASON}
      </p>
    </div>
  );
}

/** Settle thread; while bb could not check that the work landed, the quieter "Settle anyway". */
function ArchiveButton({ threadId, unverified }: { threadId: string; unverified: boolean }) {
  // bb reads only the id and resolves the thread as its own menus do.
  const [entry] = useThreadActions({ id: threadId }, { keys: ARCHIVE_KEYS });
  const [running, setRunning] = useState(false);
  return (
    <CompactButton
      size="sm"
      variant={unverified ? "outline" : "default"}
      data-testid="sc-landed-settle"
      className={cx("w-full gap-1", COARSE_TARGET_CLASS)}
      disabled={!entry || entry.action.disabled === true || running}
      onClick={() => {
        if (!entry) return;
        setRunning(true);
        // bb shows its own toast when the archive fails.
        void entry.action
          .run()
          .catch(() => {})
          .finally(() => setRunning(false));
      }}
    >
      {unverified ? "Settle anyway" : "Settle thread"}
      <Pending pending={running} icon="Check" />
    </CompactButton>
  );
}
