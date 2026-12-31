// Local (bb-plugins): the retired PullRequest(refs), kept so replies written
// before 2026-11-15 still show. Each ref is a link; the one that is this
// thread's pull request also shows Source Control's state and status line,
// read from its `statusForThread` row (watched, so Source Control reads it
// again when it hasn't lately). Other refs stay plain links: Source Control
// knows pull requests by thread, not by number.
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { PR_STATE_LABEL } from "../../../core/components/project/project";
import {
  parsePullRequestRef,
  samePullRequest,
  type ThreadPullRequest,
} from "../../../core/components/project/sourceControl";
import type { PropsOf } from "../../../core/language/types";
import { useUiRuntime } from "../../block/runtime";
import { STATE_ICON, STATE_TEXT, useThreadStatuses } from "../manage/environments";
import { CAPTION, FOCUS_RING } from "../inputs/inputs";

interface Item {
  readonly text: string;
  readonly url: string | null;
  /** Source Control's row for it, when it is this thread's pull request. */
  readonly status: { readonly pullRequest: ThreadPullRequest; readonly line: string } | null;
}

export function PullRequest({ props }: { props: PropsOf<"PullRequest"> }) {
  const { threadId } = useUiRuntime();
  const rows = useThreadStatuses(threadId === null ? [] : [threadId]);
  const row = threadId === null ? undefined : rows.statuses[threadId];
  const own =
    row?.state === "change" && row.pullRequest !== null
      ? { pullRequest: row.pullRequest, line: row.line }
      : null;
  const refs = (props.refs ?? []).filter((ref): ref is string => typeof ref === "string");
  const items: Item[] = refs.map((text) => {
    const ref = parsePullRequestRef(text);
    if (ref === null) return { text, url: null, status: null };
    const status = own !== null && samePullRequest(ref, own.pullRequest) ? own : null;
    return { text: `${ref.owner}/${ref.repo}#${ref.number}`, url: ref.url, status };
  });
  if (items.length === 0 && own !== null)
    items.push({
      text: `#${own.pullRequest.number} ${own.pullRequest.title}`,
      url: own.pullRequest.url,
      status: own,
    });
  if (items.length === 0 && rows.waiting) {
    return (
      <output aria-label="Loading the pull request" className="flex h-5 items-center">
        <Skeleton className="h-3 w-2/3 rounded-sm" />
      </output>
    );
  }
  const failure =
    rows.failure === null ? null : (
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn(CAPTION, "min-w-0 truncate")}
          title={`Source Control couldn't say: ${rows.failure}`}
        >
          Couldn't read the pull request's state
        </span>
        <CompactButton
          variant="ghost"
          size="sm"
          onClick={rows.retry}
          className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
        >
          Retry
        </CompactButton>
      </div>
    );
  if (items.length === 0)
    return (
      failure ?? <p className={CAPTION}>Pull request: see this thread's Source Control card</p>
    );
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className={cn(CAPTION, "font-medium")}>
        {items.length === 1 ? "Pull request" : "Pull requests"}
      </span>
      <ul className="flex min-w-0 flex-col gap-1 text-[13px]">
        {items.map((item, index) => (
          <li key={index} className="flex min-w-0 flex-wrap items-center gap-x-2">
            {item.url === null ? (
              <span className="min-w-0 truncate" title={item.text}>
                {item.text}
              </span>
            ) : (
              <UrlLink
                href={item.url}
                title={item.text}
                className={cn("min-w-0 truncate rounded-sm", FOCUS_RING)}
              >
                {item.text}
              </UrlLink>
            )}
            {item.status === null ? (
              rows.waiting && item.url !== null ? (
                <Skeleton aria-hidden className="h-3 w-24 rounded-sm" />
              ) : null
            ) : (
              <span
                className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
                title={item.status.pullRequest.title}
              >
                <Icon
                  name={STATE_ICON[item.status.pullRequest.state]}
                  aria-hidden
                  className={cn("size-3.5 shrink-0", STATE_TEXT[item.status.pullRequest.state])}
                />
                {PR_STATE_LABEL[item.status.pullRequest.state]} · {item.status.line}
              </span>
            )}
          </li>
        ))}
      </ul>
      {failure}
    </div>
  );
}
