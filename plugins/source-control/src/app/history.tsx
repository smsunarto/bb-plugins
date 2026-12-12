/**
 * GitButler's operation history for the thread's workspace: a snapshot it
 * took before each write, newest first. Read only, as in gitbutler
 * (`src/app/history-screen.tsx`): a restore rewrites the workspace, so each
 * row asks the agent for it in the composer instead. Read only once the
 * card is opened.
 */
import {
  experimental_Icon as Icon,
  experimental_useRpcQuery as useRpcQuery,
  useComposer,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { describeProblem } from "../core/change.ts";
import type { OplogEntry } from "../core/oplog.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { copyText } from "./clipboard.ts";
import { absoluteTime, cx, shortAge, shortId } from "./format.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@bb-plugins/ui/empty";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import {
  COARSE_ICON_TARGET_CLASS,
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  DISCLOSURE,
  DisclosureChevron,
  Hint,
  RelativeAge,
} from "./ui.tsx";
import { useActive } from "./surface-active.ts";

/**
 * `but` titles most entries with the operation's own name, as in
 * "CreateCommit". Those read as words here. Any other title is kept as written.
 */
export function operationTitle(title: string): string {
  if (!/^(?:[A-Z][a-z0-9]+)+$/.test(title)) return title;
  const [first = "", ...rest] = title.split(/(?=[A-Z])/);
  return [first, ...rest.map((word) => word.toLowerCase())].join(" ");
}

/** What the reader asks the agent for a snapshot. The tab never restores one itself. */
export function restoreRequest(entry: OplogEntry, title: string, path: string): string {
  return `Restore the GitButler workspace to snapshot ${entry.id} (${title}) with \`but oplog restore\`.\n\nCheckout: ${path}`;
}

/** `text` as a Markdown quote, ending on a new line so the reader's own words follow it unquoted. */
function quoteMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/gu, "\n").trim().split("\n");
  return `${lines.map((line) => (line.length > 0 ? `> ${line}` : ">")).join("\n")}\n`;
}

/** Quotes `text` at the end of the thread's composer and focuses it; null outside a thread. */
function useAskAgent(): ((text: string) => void) | null {
  const composer = useComposer();
  const ask = useCallback(
    (text: string) => {
      composer.insert(quoteMarkdown(text), { at: "end", block: true });
      composer.focus();
    },
    [composer],
  );
  return composer.scope.kind === "new-thread" ? null : ask;
}

function OperationRow({ entry, path }: { entry: OplogEntry; path: string }) {
  const ask = useAskAgent();
  const title = operationTitle(entry.title);
  const short = shortId(entry.id);
  const [feedback, setFeedback] = useState<"Copied" | "Copy failed" | null>(null);
  const copied = feedback === "Copied";
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      attempt.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const onCopy = async () => {
    const id = ++attempt.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setFeedback(null);
    const success = await copyText(entry.id);
    if (id !== attempt.current) return;
    setFeedback(success ? "Copied" : "Copy failed");
    timer.current = setTimeout(() => setFeedback(null), 2_000);
  };
  return (
    <li
      className="min-w-0 border-t border-border-hairline px-0.5 first:border-t-0"
      data-testid="sc-oplog-row"
    >
      <Item size="xs" className={cx("min-w-0 items-start", COARSE_ROW_CLASS)}>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-xs leading-4 font-medium text-foreground" title={title}>
            {title}
          </span>
          {entry.body ? (
            <span
              className="truncate text-[11px] leading-4 text-muted-foreground"
              title={entry.body}
            >
              {entry.body}
            </span>
          ) : null}
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[11px] leading-4 text-muted-foreground">
            <code className="font-mono tabular-nums" translate="no">
              {short}
            </code>
            {entry.createdAt ? (
              <time dateTime={entry.createdAt} title={absoluteTime(entry.createdAt)}>
                <RelativeAge every={30_000} render={(now) => shortAge(entry.createdAt!, now)} />
              </time>
            ) : null}
            {feedback ? (
              <output
                className={cx(
                  "whitespace-nowrap",
                  copied ? "text-success-foreground" : "text-destructive-text",
                )}
              >
                {feedback}
              </output>
            ) : null}
          </span>
        </span>
        <Hint label={copied ? "Copied" : `Copy snapshot id ${short}`}>
          <CompactButton
            variant="ghost"
            size="icon-xs"
            tone="muted"
            className={COARSE_ICON_TARGET_CLASS}
            aria-label={copied ? `Copied snapshot id ${short}` : `Copy snapshot id ${short}`}
            onClick={() => void onCopy()}
          >
            <Icon name={copied ? "Check" : "Copy"} className="size-3" aria-hidden />
          </CompactButton>
        </Hint>
        {ask ? (
          <Hint label={`Ask agent to restore snapshot ${short}`}>
            <CompactButton
              variant="ghost"
              size="icon-xs"
              tone="muted"
              className={COARSE_ICON_TARGET_CLASS}
              aria-label={`Ask agent to restore snapshot ${short}`}
              onClick={() => ask(restoreRequest(entry, title, path))}
            >
              <Icon name="MessageSquarePlus" className="size-3" aria-hidden />
            </CompactButton>
          </Hint>
        ) : null}
      </Item>
    </li>
  );
}

function Operations({ threadId, path }: { threadId: string; path: string }) {
  const active = useActive();
  const oplog = useRpcQuery({
    contract: sourceControlContract,
    method: "oplog",
    input: { threadId },
    enabled: active,
  });
  const data = oplog.data;
  const failed = (text: string) => (
    <Empty size="sm">
      <EmptyHeader>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          onClick={() => void oplog.refetch()}
        >
          Try again
        </CompactButton>
      </EmptyContent>
    </Empty>
  );
  if (!data)
    return oplog.error ? (
      failed(`History failed to load. ${oplog.error.message}`)
    ) : (
      <div
        className="flex flex-col gap-2 px-3 py-2"
        aria-busy="true"
        aria-label="Loading operations"
      >
        <Skeleton className="h-3 w-48 max-w-full" />
        <Skeleton className="h-3 w-40 max-w-full" />
        <Skeleton className="h-3 w-52 max-w-full" />
      </div>
    );
  if (!data.ok) return failed(`History unavailable. ${describeProblem(data.problem)}`);
  if (data.value.entries.length === 0) {
    const none = "No operations yet. GitButler lists each change it makes to this workspace here.";
    // A failed refetch over an empty list reports the error and offers Try again.
    return oplog.error ? (
      failed(`History failed to load. ${oplog.error.message}`)
    ) : (
      <EmptyState className="mx-3 my-2" messageClassName="m-0" message={none} />
    );
  }
  return (
    // Each row draws its own top rule: a divider utility would add a child selector the CSS guard refuses.
    <ol className="m-0 list-none p-0">
      {data.value.entries.map((entry) => (
        <OperationRow key={entry.id} entry={entry} path={path} />
      ))}
    </ol>
  );
}

/** A folded card at the tab's foot, for GitButler workspaces only. */
export function HistoryCard({
  threadId,
  path,
  className,
}: {
  threadId: string;
  path: string;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <section className={className} aria-label="Operation history" data-testid="sc-history">
        <header className="flex min-h-10 min-w-0 items-center px-3 py-2">
          <CollapsibleTrigger className={cx(DISCLOSURE, COARSE_ROW_CLASS)}>
            <DisclosureChevron open={open} />
            <span className="truncate text-[13px] leading-5 font-semibold text-foreground">
              Operation history
            </span>
          </CollapsibleTrigger>
        </header>
        <CollapsibleContent className="border-t border-border-hairline">
          <Operations threadId={threadId} path={path} />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
