/**
 * Cards agents wrote before the cutover, `::code-review{pr="owner/repo#12"}`,
 * `::code-review{branch="<id>" base="…" head="…"}` and
 * `::code-review{targets="<encoded JSON list of those>"}`, drawn as Source
 * Control cards. Each target resolves to its Change on the server; one that no
 * longer resolves says why instead of guessing.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  UrlLink,
  type PluginMessageDirectiveProps,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useMemo, useRef } from "react";
import { parsePrReference, prKey, prLookup, prUrl } from "../core/watch.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import type { ChangeKey } from "../core/ids.ts";
import { CardSkeleton, ChangeCard, useSeen } from "./chat-card.tsx";
import { ChangeGroup, type GroupItem } from "./group-card.tsx";
import { cx } from "./format.ts";
import { RETRY_ROW_CLASS, RetryButton, SourceControlTooltips } from "./ui.tsx";

export const LEGACY_REVIEW_DIRECTIVE = "code-review";

const BRANCH_ID = /^[0-9a-f]{12}$/;
const HEAD = /^[0-9a-f]{4,64}$/i;

type Target = { lookup: string; label: string; head: string | null; url: string | null };

/** A pull request named as `owner/repo#12` or by its GitHub URL, as a target the server resolves. */
export function pullRequestTarget(reference: string): Target | null {
  const ref = parsePrReference(reference);
  if (!ref) return null;
  return {
    lookup: prLookup(ref),
    label: prKey(ref),
    head: null,
    url: prUrl(ref),
  };
}

function target(raw: Record<string, unknown>): Target | null {
  if (typeof raw.pr === "string")
    return /^[^/]+\/[^#]+#\d+$/.test(raw.pr) ? pullRequestTarget(raw.pr) : null;
  if (typeof raw.branch === "string" && BRANCH_ID.test(raw.branch)) {
    const head = typeof raw.head === "string" && HEAD.test(raw.head) ? raw.head : null;
    return { lookup: `branch:${raw.branch}`, label: "a local branch", head, url: null };
  }
  return null;
}

/** The card's targets from its untrusted attributes; null when they name none. */
export function legacyTargets(
  attributes: Readonly<Record<string, string | undefined>>,
): Target[] | null {
  if (attributes.targets !== undefined) {
    let list: unknown;
    try {
      list = JSON.parse(decodeURIComponent(attributes.targets));
    } catch {
      return null;
    }
    if (!Array.isArray(list) || list.length === 0 || list.length > 25) return null;
    const targets = list.map((each) =>
      typeof each === "object" && each !== null ? target(each as Record<string, unknown>) : null,
    );
    return targets.every((each) => each !== null) ? (targets as Target[]) : null;
  }
  const one = target(attributes);
  return one ? [one] : null;
}

export function LegacyReviewDirective({
  attributes,
  source,
  message,
}: PluginMessageDirectiveProps) {
  const targets = useMemo(() => legacyTargets(attributes), [attributes]);
  if (!targets)
    return (
      <code data-bb-plugin="source-control" data-testid="sc-legacy-invalid">
        {source}
      </code>
    );
  return (
    <SourceControlTooltips>
      <LegacyCards targets={targets} threadId={message.threadId} />
    </SourceControlTooltips>
  );
}

function LegacyNote({
  target,
  found,
  retrying,
  onRetry,
}: {
  target: Target;
  /** Undefined when the lookup failed. */
  found: Found;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      className={cx(
        "flex w-full max-w-[576px] min-w-0 items-center gap-2 rounded-lg border border-solid border-border bg-background px-3 py-2 text-xs leading-4 text-muted-foreground",
        !found && RETRY_ROW_CLASS,
      )}
    >
      {found ? (
        <span className="min-w-0 flex-1">
          {found.problem ?? `Source Control cannot find ${target.label}.`}
          {target.url ? (
            <>
              {" "}
              <UrlLink href={target.url}>Open {target.label} on GitHub</UrlLink>
            </>
          ) : null}
        </span>
      ) : (
        <>
          <span className="min-w-0 flex-1">
            Could not look up {target.label}.
            {target.url ? (
              <>
                {" "}
                <UrlLink href={target.url}>Open {target.label} on GitHub</UrlLink>
              </>
            ) : null}
          </span>
          <RetryButton
            pending={retrying}
            onClick={onRetry}
            name={`Retry looking up ${target.label}`}
          />
        </>
      )}
    </div>
  );
}

type Found = { key: ChangeKey | null; problem: string | null } | undefined;

/** One target as its Change card; several as one grouped card with Ship all and Merge all. */
export function LegacyCards({ targets, threadId }: { targets: Target[]; threadId: string }) {
  const root = useRef<HTMLDivElement>(null);
  const visible = useSeen(root);
  const keys = useMemo(() => targets.map((each) => each.lookup), [targets]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "legacyChange",
    keys,
    enabled: visible,
  });
  const data = query.data;
  const failed = query.error !== null;
  const { refetch } = query;
  const onRetry = useCallback(() => void refetch(), [refetch]);
  const items = useMemo(
    () =>
      targets.map((each): GroupItem => {
        const found = data?.[each.lookup];
        if (!found && !failed) return { id: each.lookup, note: <CardSkeleton />, reading: true };
        return found?.key
          ? { id: each.lookup, entry: { key: found.key, revision: each.head } }
          : {
              id: each.lookup,
              note: (
                <LegacyNote
                  target={each}
                  found={found}
                  retrying={query.isFetching}
                  onRetry={onRetry}
                />
              ),
            };
      }),
    [targets, data, failed, query.isFetching, onRetry],
  );
  if (items.length > 1)
    return (
      <div ref={root} data-bb-plugin="source-control" data-testid="sc-legacy-card">
        <ChangeGroup items={items} threadId={threadId} />
      </div>
    );
  const [only] = items;
  return (
    <div
      ref={root}
      data-bb-plugin="source-control"
      data-testid="sc-legacy-card"
      className="flex flex-col"
    >
      {only && "entry" in only ? (
        <ChangeCard changeKey={only.entry.key} revision={only.entry.revision} threadId={threadId} />
      ) : only && "reading" in only ? (
        <div className="@container my-2 flex w-full min-w-0">{only.note}</div>
      ) : (
        only?.note
      )}
    </div>
  );
}
