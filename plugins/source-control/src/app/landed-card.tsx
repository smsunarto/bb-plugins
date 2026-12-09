/**
 * The Landed card an agent puts in its reply once its work merged or reached
 * the default branch: `::source-control-landed{prs="…" commits="…" account="…"}`,
 * and the same card under its pre-cutover name `::code-review-landed`. It
 * lists each pull request and commit as GitHub reports it now and settles
 * the thread with bb's own Archive. Ported from
 * `plugins/code-review/src/app/landed-embed.tsx`.
 */
import {
  UrlLink,
  experimental_Icon as Icon,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_useThreadActions as useThreadActions,
  useRpc,
  useSdk,
  type PluginBrowserBbSdk,
  type PluginMessageDirectiveProps,
  type PluginSidebarThread,
  type PluginThreadActionTarget,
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
  sameCommit,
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

function isLongLivedThread(thread: {
  originPluginId?: string | null;
  parentThreadId: string | null;
}): boolean {
  const origin = thread.originPluginId;
  return (
    origin != null && LONG_LIVED_ORIGIN_PLUGIN_IDS.has(origin) && thread.parentThreadId === null
  );
}

const PR_ICONS = { merged: "GitMerge", open: "GitPullRequest", closed: "GitPullRequestClosed" };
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
  const [retrying, setRetrying] = useState(false);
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
      setRetrying(true);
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
      } finally {
        if (live) setRetrying(false);
      }
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [rpc, request, active]);
  const retry = useCallback(() => {
    settledRef.current = { input, settled: false };
    setAttempt((n) => n + 1);
  }, [input]);
  return { read, retrying, retry };
}

function LandedCard({ target, threadId }: { target: LandedListed; threadId: string }) {
  const root = useRef<HTMLElement>(null);
  const visible = useSeen(root);
  const active = useSurfaceActive(visible);
  const { read, retrying, retry } = useLanded(target, threadId, active);
  const data = read.state === "ready" ? read.landed : undefined;
  const failed = read.state === "failed";
  const look = landedLook(read, target.prs.length + target.commits.length);
  return (
    <section
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-landed-card"
      aria-label="Landed work"
      className="my-3 w-full max-w-[576px] overflow-hidden rounded-lg border border-solid border-border bg-background text-xs leading-4 text-foreground"
    >
      <div className="flex items-start gap-2 p-3 pb-2">
        <Icon name={look.icon} className={cx("size-4 shrink-0", look.iconTone)} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="whitespace-nowrap">Source Control</span>
            <span aria-live="polite" className={cx("whitespace-nowrap", look.textTone)}>
              {look.status}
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
            read={data?.commits.find((commit) => sameCommit(commit.ref, ref))}
          />
        ))}
      </ul>
      {read.state === "failed" ? (
        <Alert variant="warning" className="mx-3 my-2 w-auto">
          <AlertDescription className={cx("flex min-w-0 items-center gap-2", RETRY_ROW_CLASS)}>
            <span className="min-w-0 flex-1">{failedText(read.message)}</span>
            <RetryButton pending={retrying} onClick={retry} name="Retry checking landed work" />
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="px-3 pt-1 pb-3">
        <SettleButton threadId={threadId} unverified={failed} />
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
      status: "Checking",
      icon: "CircleCheck",
      iconTone: "text-muted-foreground",
      textTone: "",
    };
  const done = total - notLanded(read.landed).length;
  return done === total
    ? { status: "Landed", icon: "CircleCheck", iconTone: "text-success", textTone: "text-success" }
    : {
        status: `${done} of ${total} landed`,
        icon: "CircleCheck",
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
            className={`size-3 shrink-0 ${read?.state === "merged" ? "text-success" : "text-muted-foreground"}`}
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
            className={`size-3 shrink-0 ${read?.landed ? "text-success" : "text-muted-foreground"}`}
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

type StoredThread = Awaited<ReturnType<PluginBrowserBbSdk["threads"]["get"]>>;

/**
 * Settles the thread with bb's own Archive, so its confirmation, split-pane
 * cleanup and Undo toast all apply. The sidebar's live list answers for an
 * active thread; a thread missing from it is read from bb.
 */
const SettleButton = memo(function SettleButton({
  threadId,
  unverified,
}: {
  threadId: string;
  unverified: boolean;
}) {
  const sidebar = useSidebarThreads();
  const row = sidebar.threads.find((each) => each.id === threadId);
  const sdk = useSdk();
  const [stored, setStored] = useState<StoredThread | null>(null);
  const [asked, setAsked] = useState(0);
  const needRead = row === undefined && sidebar.status === "ready";
  // Archiving asks again: each ask is a new read of the same thread.
  const readRequest = useMemo(
    () => (needRead ? { threadId, asked } : null),
    [needRead, threadId, asked],
  );
  useEffect(() => {
    if (!readRequest) return;
    let live = true;
    sdk.threads.get({ threadId: readRequest.threadId }).then(
      (thread) => live && setStored(thread),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [sdk, readRequest]);
  const resolved = useMemo(
    () =>
      row
        ? { thread: row, target: rowTarget(row) }
        : stored
          ? { thread: stored, target: storedTarget(stored) }
          : null,
    [row, stored],
  );
  if (resolved && resolved.target.archivedAt === null && isLongLivedThread(resolved.thread))
    return <StaysOpenButton />;
  if (resolved && resolved.target.archivedAt === null)
    return (
      <ArchiveButton
        target={resolved.target}
        unverified={unverified}
        onDone={() => setAsked((n) => n + 1)}
      />
    );
  const settled = resolved !== null;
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
function ArchiveButton({
  target,
  unverified,
  onDone,
}: {
  target: PluginThreadActionTarget;
  unverified: boolean;
  onDone: () => void;
}) {
  const [entry] = useThreadActions(target, { keys: ARCHIVE_KEYS });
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
          .finally(() => {
            setRunning(false);
            onDone();
          });
      }}
    >
      {unverified ? "Settle anyway" : "Settle thread"}
      <Pending pending={running} icon="Check" />
    </CompactButton>
  );
}

/** The fields bb's thread actions read, from bb's own read of a thread the sidebar leaves out. */
function storedTarget(thread: StoredThread): PluginThreadActionTarget {
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    parentNotifications: thread.parentNotifications,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: false,
    status: thread.status,
    environment: thread.environmentId ? { id: thread.environmentId, path: null } : null,
  };
}

/** The fields bb's thread actions read, copied from the sidebar's row. */
function rowTarget(thread: PluginSidebarThread): PluginThreadActionTarget {
  const environment = thread.environment;
  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId,
    parentNotifications: thread.parentNotifications,
    archivedAt: thread.archivedAt,
    pinnedAt: thread.pinnedAt,
    sectionId: thread.sectionId,
    isUnread: thread.isUnread,
    status: thread.status,
    environment:
      environment?.id == null ? null : { id: environment.id, path: environment.path ?? null },
  };
}
