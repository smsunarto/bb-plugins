import {
  experimental_ThreadTitleText as ThreadTitleMarkup,
  experimental_threadDisplayTitle as threadDisplayTitle,
  experimental_useThread as useThread,
  experimental_useThreadActions as useThreadActions,
  experimental_useThreadTitleDisplayText as useThreadTitleDisplayText,
  type ExperimentalThreadHeaderTitleProps,
} from "@get-bb/plugin-sdk/app";
import { ScopeChip, splitTitleScope } from "@bb-plugins/ui/scope-chip";
import { Shimmer } from "./shimmer";

const RENAME = { keys: ["bb--core/rename"] };

/** The title at the top of an open thread: bb's own, with its `[Scope]` as a chip. */
export function ThreadHeaderTitle({ threadId }: ExperimentalThreadHeaderTitleProps) {
  const { status, thread } = useThread(threadId);
  if (status === "loading") return <Shimmer className="h-4 w-48 max-w-full" />;
  if (thread === null) return null;
  return <HeaderTitle threadId={threadId} title={threadDisplayTitle(thread)} />;
}

function HeaderTitle({ threadId, title }: { threadId: string; title: string }) {
  // bb renames on a double-click only while the title is its own, so this one
  // opens bb's rename dialog instead, on every title.
  const [rename] = useThreadActions({ id: threadId }, RENAME);
  const tooltip = useThreadTitleDisplayText(title);
  const scoped = splitTitleScope(title);
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the thread's menu and shortcut rename it too
    <div
      className="flex min-w-0 items-baseline gap-1.5"
      title={tooltip}
      onDoubleClick={() => void rename?.action.run()}
    >
      {scoped === null ? null : (
        <ScopeChip scope={scoped.scope} className="max-w-[min(55%,14rem)]" />
      )}
      <ThreadTitleMarkup title={scoped?.rest ?? title} />
    </div>
  );
}
