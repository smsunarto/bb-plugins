/**
 * The thread's repository on other machines: each other host the placement
 * table has a checkout on, with that repository's branches there as it last
 * read them, and this thread's Change marked where it is. Ported from
 * gitbutler (`src/app/other-machines.tsx`), reading through the review
 * page's per-host lists instead of asking every machine for every path.
 *
 * Folded, it reads nothing. Opened, it reads each host on its own: one that is
 * slow or offline stays pending, or shows its last read and why it is old,
 * with a Retry, without holding the others back. Each of the repository's checkouts there
 * can be opened, in a thread on it, or given a new chat; where to is read on
 * the click, since it can change any time before.
 */
import {
  experimental_Icon as Icon,
  experimental_machineIconName as machineIconName,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState } from "react";
import { describeProblem, readAgo, type Problem } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeRow, HostRows } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { cx } from "./format.ts";
import { useOpenReview } from "./open-review.ts";
import { StateBadge } from "./page/rail.tsx";
import { CompactButton } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  DISCLOSURE,
  DisclosureChevron,
  Pending,
  RETRY_ROW_CLASS,
  RetryButton,
} from "./ui.tsx";
import { useKeyedFailure, useNow } from "./page/hooks.ts";
import { useActive } from "./surface-active.ts";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item, ItemActions, ItemContent, ItemFooter, ItemMedia } from "@bb-plugins/ui/item";

type Checkout = { path: string; repo: string | null; unread?: true };
type Host = { hostId: string; name: string; icon?: string; checkouts: Checkout[] };

/** bb's icon for a machine whose kind and OS it has not said, or an older server's row with no icon. */
const UNKNOWN_MACHINE = { kind: null, os: null } as const;

/** The repository's rows on one host, this thread's Change first. */
export function repositoryRows(
  source: HostRows | undefined,
  repo: string,
  changeKey: ChangeKey | null,
): ChangeRow[] {
  const wanted = repo.toLowerCase();
  const rows = (source?.read?.rows ?? []).filter((row) => row.repo.toLowerCase() === wanted);
  return rows.sort((a, b) => Number(b.key === changeKey) - Number(a.key === changeKey));
}

type OpenReview = ReturnType<typeof useOpenReview>;

function BranchRow({
  row,
  mine,
  openReview,
}: {
  row: ChangeRow;
  mine: boolean;
  openReview: OpenReview;
}) {
  return (
    <li className="flex min-w-0 border-t border-border-hairline px-1 first:border-t-0">
      <Item
        asChild
        size="row"
        className={cx("min-h-8 min-w-0 flex-1 cursor-pointer", COARSE_ROW_CLASS)}
      >
        <button type="button" title={row.title} onClick={() => openReview({ key: row.key })}>
          <StateBadge state={row.state} className="h-4 leading-3" />
          <span className="min-w-0 truncate text-xs leading-4 text-foreground" translate="no">
            {row.number !== null ? `#${row.number} · ${row.branch}` : row.branch}
          </span>
          {mine ? (
            <span className="shrink-0 text-[11px] leading-4 text-muted-foreground">
              This change
            </span>
          ) : null}
        </button>
      </Item>
    </li>
  );
}

/** The last segment of a checkout's path, which is what tells checkouts apart at a glance. */
const leaf = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) || path;

type Opening = "open" | "chat" | null;

/** Open checkout and New chat for one checkout: where to is read on the click. */
function CheckoutActions({ hostId, checkout }: { hostId: string; checkout: Checkout }) {
  const rpc = useRpc<typeof sourceControlContract>();
  const navigate = useBbNavigate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [opening, setOpening] = useState<Opening>(null);
  const [reason, setReason] = useState<string | null>(null);
  const go = async (kind: "open" | "chat") => {
    setOpening(kind);
    setReason(null);
    try {
      const answer = await rpc.call("checkoutChat", { hostId, path: checkout.path });
      if (!mounted.current) return;
      if (answer.state !== "ready") setReason(answer.reason);
      else if (kind === "open") navigate.toThread(answer.threadId);
      else
        navigate.toCompose({
          projectId: answer.projectId,
          environmentId: answer.environmentId,
          hostId: answer.hostId,
          focusPrompt: true,
        });
    } catch (error) {
      if (mounted.current)
        setReason(error instanceof Error ? error.message : "bb could not find this checkout.");
    } finally {
      if (mounted.current) setOpening(null);
    }
  };
  return (
    <li className="min-w-0 border-t border-border-hairline px-0.5" data-testid="sc-other-checkout">
      <Item size="xs" className="min-w-0 gap-x-2 gap-y-1">
        <ItemMedia>
          <Icon name="Folder" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </ItemMedia>
        <ItemContent className="basis-32" title={checkout.path}>
          <code
            className="min-w-0 truncate font-mono text-[11px] leading-4 text-muted-foreground"
            translate="no"
          >
            {leaf(checkout.path)}
          </code>
        </ItemContent>
        <ItemActions className="shrink-0 gap-1">
          <CompactButton
            size="sm"
            variant="ghost"
            className={COARSE_TARGET_CLASS}
            disabled={opening !== null}
            aria-busy={opening === "open"}
            aria-label={`Open checkout ${checkout.path}`}
            onClick={() => void go("open")}
          >
            <Pending pending={opening === "open"} />
            Open checkout
          </CompactButton>
          <CompactButton
            size="sm"
            variant="outline"
            className={COARSE_TARGET_CLASS}
            disabled={opening !== null}
            aria-busy={opening === "chat"}
            aria-label={`New chat in ${checkout.path}`}
            onClick={() => void go("chat")}
          >
            <Pending pending={opening === "chat"} icon="MessageSquarePlus" />
            New chat
          </CompactButton>
        </ItemActions>
        {reason ? (
          <ItemFooter>
            <output className="m-0 block text-[11px] leading-4 text-muted-foreground">
              {reason}
            </output>
          </ItemFooter>
        ) : null}
      </Item>
    </li>
  );
}

/**
 * The host header's note: the host's own problem, else the problem of one of
 * this repository's checkouts there, else the age of the last read. A host
 * none of whose checkouts has read yet cannot say which repository each is,
 * so its first checkout's problem shows in every section.
 */
function hostNote(
  source: HostRows | undefined,
  checkouts: readonly Checkout[],
  now: number,
): { note: string | null; problem: Problem | null } {
  const lastRead = source?.read?.at ?? null;
  const mine =
    source?.checkouts.find((each) => checkouts.some((checkout) => checkout.path === each.path)) ??
    (source && !source.read ? source.checkouts[0] : undefined);
  const shown = source?.problem
    ? { problem: source.problem, at: lastRead }
    : mine
      ? { problem: mine.problem, at: mine.at }
      : null;
  if (!shown) return { problem: null, note: lastRead === null ? null : readAgo(lastRead, now) };
  const text = describeProblem(shown.problem);
  return {
    problem: shown.problem,
    note: shown.at === null ? text : `${text} ${readAgo(shown.at, now)}.`,
  };
}

function HostBody({
  host,
  source,
  readError,
  rows,
  checkouts,
  unread,
  repo,
  changeKey,
  openReview,
  onRetryRead,
}: {
  host: Host;
  source: HostRows | undefined;
  readError: string | null;
  rows: readonly ChangeRow[];
  checkouts: readonly Checkout[];
  /** A checkout there may be the repository's: bb has not read it yet, or could not. */
  unread: "reading" | "failed" | null;
  repo: string;
  changeKey: ChangeKey | null;
  openReview: OpenReview;
  onRetryRead: () => void;
}) {
  // Why a checkout there can't be read is on the machine's own line.
  if (source?.read && rows.length + checkouts.length === 0 && unread === "failed") return null;
  if (source?.read && !(rows.length + checkouts.length === 0 && unread)) {
    if (rows.length === 0 && checkouts.length === 0) {
      return (
        <EmptyState
          className="mx-3 mb-2"
          messageClassName="m-0"
          message={`No checkout of ${repo} here.`}
        />
      );
    }
    return (
      <ul className="m-0 list-none p-0">
        {rows.map((row) => (
          <BranchRow key={row.key} row={row} mine={row.key === changeKey} openReview={openReview} />
        ))}
        {checkouts.map((checkout) => (
          <CheckoutActions key={checkout.path} hostId={host.hostId} checkout={checkout} />
        ))}
      </ul>
    );
  }
  if (
    source &&
    !source.read &&
    (source.problem || (source.checkouts.length > 0 && unread !== "reading"))
  )
    return null;
  if (readError) {
    return (
      <div className={cx("flex min-w-0 items-center gap-2 px-3 pb-2", RETRY_ROW_CLASS)}>
        <p className="m-0 min-w-0 flex-1 text-xs leading-4 text-muted-foreground">
          Couldn't read {host.name}. {readError}
        </p>
        <RetryButton pending={false} onClick={onRetryRead} name={`Retry ${host.name}`} />
      </div>
    );
  }
  return (
    <div className="px-3 pb-2" aria-busy="true" aria-label={`Reading ${host.name}`}>
      <Skeleton className="h-4 w-48 max-w-full" />
    </div>
  );
}

function HostNoteLine({
  source,
  checkouts,
  problem,
  now,
}: {
  source: HostRows | undefined;
  checkouts: readonly Checkout[];
  problem: Problem | null;
  now?: number;
}) {
  const active = useActive();
  const liveNow = useNow(30_000, now === undefined && active);
  const { note } = hostNote(source, checkouts, now ?? liveNow);
  if (!note) return null;
  return (
    <span
      className={cx(
        "ms-auto min-w-0 truncate text-[11px] leading-4",
        problem ? "text-warning" : "text-muted-foreground",
      )}
      title={note}
    >
      {note}
    </span>
  );
}

function hostProblem(source: HostRows | undefined, checkouts: readonly Checkout[]): Problem | null {
  if (source?.problem) return source.problem;
  const mine =
    source?.checkouts.find((each) => checkouts.some((checkout) => checkout.path === each.path)) ??
    (source && !source.read ? source.checkouts[0] : undefined);
  return mine?.problem ?? null;
}

function HostSection({
  host,
  source,
  readError,
  repo,
  changeKey,
  openReview,
  retrying,
  retry,
  onRetryRead,
  now,
}: {
  host: Host;
  source: HostRows | undefined;
  readError: string | null;
  repo: string;
  changeKey: ChangeKey | null;
  openReview: OpenReview;
  /** Whether a Retry of this host is reading it now. */
  retrying: boolean;
  retry: (hostId: string) => void;
  onRetryRead: () => void;
  now?: number;
}) {
  const rows = useMemo(() => repositoryRows(source, repo, changeKey), [source, repo, changeKey]);
  const checkouts = useMemo(
    () => host.checkouts.filter((each) => each.repo?.toLowerCase() === repo.toLowerCase()),
    [host.checkouts, repo],
  );
  const unread = useMemo(() => host.checkouts.filter((each) => each.unread), [host.checkouts]);
  // With none of the repository's checkouts known there, one bb can't read may be it.
  const concerned = checkouts.length > 0 ? checkouts : unread;
  const problem = hostProblem(source, concerned);
  // Each says it was read or why not on its own: one that failed does not answer for the others.
  const reading =
    !source?.problem &&
    unread.some((each) => !source?.checkouts.some(({ path }) => path === each.path));
  const hasRetry = Boolean(problem || (readError && !source));
  return (
    <section
      className="flex min-w-0 flex-col border-t border-border-hairline first:border-t-0"
      aria-label={`On ${host.name}`}
      data-testid="sc-other-host"
    >
      <header
        className={cx(
          "flex min-h-8 min-w-0 items-center gap-2 px-3 py-1",
          hasRetry && RETRY_ROW_CLASS,
        )}
      >
        <Icon
          name={host.icon ?? machineIconName(UNKNOWN_MACHINE)}
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <span className="min-w-0 truncate text-xs leading-4 font-medium text-foreground">
          {host.name}
        </span>
        <HostNoteLine source={source} checkouts={concerned} problem={problem} now={now} />
        {problem ? (
          <RetryButton
            pending={retrying}
            onClick={() => retry(host.hostId)}
            name={`Retry ${host.name}`}
          />
        ) : null}
      </header>
      <HostBody
        host={host}
        source={source}
        readError={readError}
        rows={rows}
        checkouts={checkouts}
        unread={unread.length === 0 ? null : reading ? "reading" : "failed"}
        repo={repo}
        changeKey={changeKey}
        openReview={openReview}
        onRetryRead={onRetryRead}
      />
    </section>
  );
}

function Hosts({
  hostId,
  repo,
  changeKey,
  openReview,
  now,
}: {
  hostId: string;
  repo: string;
  changeKey: ChangeKey | null;
  openReview: OpenReview;
  now?: number;
}) {
  const active = useActive();
  const list = useRpcQuery({
    contract: sourceControlContract,
    method: "checkoutHosts",
    input: {},
    enabled: active,
  });
  const hosts = useMemo(
    () => (list.data?.hosts ?? []).filter((host) => host.hostId !== hostId),
    [list.data, hostId],
  );
  const keys = useMemo(() => hosts.map((host) => host.hostId), [hosts]);
  // Keyed by host: each one's answer arrives, and is shown, on its own.
  const reads = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "hostChanges",
    keys,
    enabled: active && keys.length > 0,
  });
  const readError = useKeyedFailure(reads, active ? keys.join() : null);
  // Retry reads the host's troubled checkouts now, back-off or not, then its rows again.
  const retryHost = useRpcMutation({ contract: sourceControlContract, method: "retryHost" });
  const retrying = useMemo(
    () => new Set(retryHost.pendingInputs.map((input) => input.hostId)),
    [retryHost.pendingInputs],
  );
  const retry = (id: string) => {
    void retryHost
      .mutate({ hostId: id })
      .catch(() => undefined)
      .finally(() => void reads.refetchKeys([id]));
  };
  if (!list.data)
    return list.error ? (
      <div className={cx("flex min-w-0 items-center gap-2 px-3 py-2", RETRY_ROW_CLASS)}>
        <p className="m-0 min-w-0 flex-1 text-xs leading-4 text-muted-foreground">
          Couldn't list the other machines. {list.error.message}
        </p>
        <RetryButton
          pending={list.isFetching}
          onClick={() => void list.refetch()}
          name="Retry listing other machines"
        />
      </div>
    ) : (
      <div className="px-3 py-2" aria-busy="true">
        <Skeleton className="h-4 w-40 max-w-full" />
      </div>
    );
  if (hosts.length === 0)
    return (
      <EmptyState
        className="mx-3 my-2"
        messageClassName="m-0"
        message="bb knows no checkout on another machine."
      />
    );
  return (
    <div className="flex min-w-0 flex-col">
      {hosts.map((host) => (
        <HostSection
          key={host.hostId}
          host={host}
          source={reads.data?.[host.hostId]}
          readError={readError}
          repo={repo}
          changeKey={changeKey}
          openReview={openReview}
          retrying={retrying.has(host.hostId)}
          retry={retry}
          onRetryRead={() => void reads.refetch()}
          now={now}
        />
      ))}
    </div>
  );
}

/** A folded card at the tab's foot, for a checkout whose repository is on GitHub. */
export function OtherMachinesCard({
  threadId,
  hostId,
  repo,
  changeKey,
  className,
  now,
}: {
  /** The thread whose side panel a branch's review opens in. */
  threadId: string;
  hostId: string;
  /** `owner/name` on GitHub: what recognizes the repository on another machine. */
  repo: string;
  changeKey: ChangeKey | null;
  className: string;
  /** Optional clock override for deterministic tests; omitted in production so `HostNoteLine` ticks independently. */
  now?: number;
}) {
  const [open, setOpen] = useState(false);
  const openReview = useOpenReview(threadId);
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <section className={className} aria-label="Other machines" data-testid="sc-other-machines">
        <header className="flex min-h-10 min-w-0 items-center px-3 py-2">
          <CollapsibleTrigger className={cx(DISCLOSURE, COARSE_ROW_CLASS)}>
            <DisclosureChevron open={open} />
            <span className="truncate text-[13px] leading-5 font-semibold text-foreground">
              Other machines
            </span>
          </CollapsibleTrigger>
        </header>
        <CollapsibleContent className="border-t border-border-hairline">
          <Hosts
            hostId={hostId}
            repo={repo}
            changeKey={changeKey}
            openReview={openReview}
            now={now}
          />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
