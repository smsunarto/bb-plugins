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
import { DISCLOSURE, DisclosureChevron, Pending, RetryButton } from "./ui.tsx";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item, ItemActions, ItemContent, ItemFooter, ItemMedia } from "@bb-plugins/ui/item";

type Checkout = { path: string; repo: string | null };
type Host = { hostId: string; name: string; checkouts: Checkout[] };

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
      <Item asChild size="row" className="min-h-8 min-w-0 flex-1 cursor-pointer">
        <button type="button" title={row.title} onClick={() => openReview({ key: row.key })}>
          <StateBadge state={row.state} className="h-4 leading-3" />
          <span className="min-w-0 truncate text-[12px] leading-4 text-foreground" translate="no">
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

function HostSection({
  host,
  source,
  repo,
  changeKey,
  now,
  openReview,
  retrying,
  retry,
}: {
  host: Host;
  source: HostRows | undefined;
  repo: string;
  changeKey: ChangeKey | null;
  now: number;
  openReview: OpenReview;
  /** Whether a Retry of this host is reading it now. */
  retrying: boolean;
  retry: (hostId: string) => void;
}) {
  const rows = useMemo(() => repositoryRows(source, repo, changeKey), [source, repo, changeKey]);
  const checkouts = useMemo(
    () => host.checkouts.filter((each) => each.repo?.toLowerCase() === repo.toLowerCase()),
    [host.checkouts, repo],
  );
  const { note, problem } = hostNote(source, checkouts, now);
  return (
    <section
      className="flex min-w-0 flex-col border-t border-border-hairline first:border-t-0"
      aria-label={`On ${host.name}`}
      data-testid="sc-other-host"
    >
      <header className="flex min-h-8 min-w-0 items-center gap-2 px-3 py-1">
        <Icon name="Laptop" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate text-[12px] leading-4 font-medium text-foreground">
          {host.name}
        </span>
        {note ? (
          <span
            className={cx(
              "ms-auto min-w-0 truncate text-[11px] leading-4",
              problem ? "text-warning" : "text-muted-foreground",
            )}
            title={note}
          >
            {note}
          </span>
        ) : null}
        {problem ? (
          <RetryButton
            pending={retrying}
            onClick={() => retry(host.hostId)}
            name={`Retry ${host.name}`}
          />
        ) : null}
      </header>
      {source?.read ? (
        rows.length > 0 || checkouts.length > 0 ? (
          <ul className="m-0 list-none p-0">
            {rows.map((row) => (
              <BranchRow
                key={row.key}
                row={row}
                mine={row.key === changeKey}
                openReview={openReview}
              />
            ))}
            {checkouts.map((checkout) => (
              <CheckoutActions key={checkout.path} hostId={host.hostId} checkout={checkout} />
            ))}
          </ul>
        ) : (
          <EmptyState
            className="mx-3 mb-2"
            messageClassName="m-0"
            message={`No checkout of ${repo} here.`}
          />
        )
      ) : source && (source.problem || source.checkouts.length > 0) ? null : (
        <div className="px-3 pb-2" aria-busy="true" aria-label={`Reading ${host.name}`}>
          <Skeleton className="h-4 w-48 max-w-full" />
        </div>
      )}
    </section>
  );
}

function Hosts({
  hostId,
  repo,
  changeKey,
  now,
  openReview,
}: {
  hostId: string;
  repo: string;
  changeKey: ChangeKey | null;
  now: number;
  openReview: OpenReview;
}) {
  const list = useRpcQuery({ contract: sourceControlContract, method: "checkoutHosts", input: {} });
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
    enabled: keys.length > 0,
  });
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
      <p className="m-0 px-3 py-2 text-[12px] leading-4 text-muted-foreground">
        Couldn't list the other machines. {list.error.message}
      </p>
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
          repo={repo}
          changeKey={changeKey}
          now={now}
          openReview={openReview}
          retrying={retrying.has(host.hostId)}
          retry={retry}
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
  now,
  className,
}: {
  /** The thread whose side panel a branch's review opens in. */
  threadId: string;
  hostId: string;
  /** `owner/name` on GitHub: what recognizes the repository on another machine. */
  repo: string;
  changeKey: ChangeKey | null;
  now: number;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const openReview = useOpenReview(threadId);
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <section className={className} aria-label="Other machines" data-testid="sc-other-machines">
        <header className="flex min-h-10 min-w-0 items-center px-3 py-2">
          <CollapsibleTrigger className={DISCLOSURE}>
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
            now={now}
            openReview={openReview}
          />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
