import { createContext, useContext, useMemo, type ReactNode } from "react";
import { experimental_useSidebarThreads as useSidebarThreads } from "@get-bb/plugin-sdk/app";
import { ShareIcon, useShareAction } from "@/components/ui/share-button";
import { canShare, resolveHttpShareUrl, type SharePayload } from "@/lib/native-shell";
import { appTitle } from "./appDocument";
import { IconButton, type IconButtonProps } from "./components/iconButton";
import type { AnswerTarget } from "./LiveUi";

/**
 * True inside a top-level titled Card that already owns Share for its surface,
 * so inner Code/Snippet/Logs blocks do not render a second Share button.
 */
export const CardShareContext = createContext(false);

/** Memoized per-mount read of share capability. */
export function useCanShare(): boolean {
  return useMemo(() => canShare(), []);
}

/**
 * Resolve a thread's canonical http(s) URL from `PluginSidebarThread.href` for
 * the block's own runtime `threadId`. Never falls back to another thread, so
 * hidden side-chat threads, archived threads, and gallery previews hide Share.
 */
function useThreadShareUrl(threadId: string): string | undefined {
  const { threads } = useSidebarThreads();
  return useMemo(() => {
    const thread = threads.find((candidate) => candidate.id === threadId);
    return resolveHttpShareUrl(thread?.href);
  }, [threadId, threads]);
}

function useThreadSharePayload(title: string, threadId: string): SharePayload | null {
  const url = useThreadShareUrl(threadId);
  return useMemo(() => (url === undefined ? null : { title, url }), [title, url]);
}

/**
 * An icon-only Share control composing `IconButton`, the shared `ShareIcon`,
 * and `useShareAction`. Hidden when sharing is unavailable, when an enclosing
 * titled Card owns Share, or when the fitted payload has neither text nor an
 * http(s) URL.
 */
export function ShareActionButton({
  label,
  tooltip = "Share",
  payload,
  className,
  ...props
}: Omit<IconButtonProps, "children" | "onClick" | "tooltipLayer"> & {
  payload: SharePayload | null | undefined;
}) {
  const suppressed = useContext(CardShareContext);
  const onShare = useShareAction(suppressed ? null : payload);
  if (onShare === null) return null;
  return (
    <IconButton label={label} tooltip={tooltip} onClick={onShare} className={className} {...props}>
      <ShareIcon />
    </IconButton>
  );
}

function CardShareInner({
  title,
  threadId,
  heading,
  children,
}: {
  title: string | null;
  threadId: string;
  heading: ReactNode;
  children: ReactNode;
}) {
  const url = useThreadShareUrl(threadId);
  const hasTitle = title !== null && title !== "";
  const payload = useMemo(
    () => (hasTitle && url !== undefined ? { title, url } : null),
    [hasTitle, title, url],
  );
  return (
    <>
      {hasTitle ? (
        <div className="flex min-w-0 items-start justify-between gap-2">
          {heading}
          <ShareActionButton
            label={`Share ${title}`}
            tooltip="Share"
            payload={payload}
            className="shrink-0"
          />
        </div>
      ) : null}
      <CardShareContext value={payload !== null}>{children}</CardShareContext>
    </>
  );
}

/**
 * Renders a top-level Card's optional heading + Share button and provides a
 * boolean `CardShareContext` synchronously. Branches only on `useCanShare()`
 * and `threadId !== null` (both fixed for a Card mount), so title changes
 * never remount `children`. Subscribes once per Card when sharing is available
 * inside a thread, regardless of title or inner block count.
 */
export function CardShare({
  title,
  threadId,
  heading,
  children,
}: {
  title: string | null;
  threadId: string | null;
  heading: ReactNode;
  children: ReactNode;
}) {
  const available = useCanShare();
  if (!available || threadId === null) {
    return (
      <>
        {title !== null && title !== "" ? (
          <div className="flex min-w-0 items-start justify-between gap-2">{heading}</div>
        ) : null}
        {children}
      </>
    );
  }
  return (
    <CardShareInner title={title} threadId={threadId} heading={heading}>
      {children}
    </CardShareInner>
  );
}

function AppShareButtonInner({
  html,
  threadId,
  full,
}: {
  html: string;
  threadId: string;
  full: boolean;
}) {
  const title = useMemo(() => appTitle(html) || "App", [html]);
  const payload = useThreadSharePayload(title, threadId);
  if (payload === null) return null;
  return (
    <span className="inline-flex" title={full ? "Share app" : undefined}>
      <ShareActionButton label="Share app" tooltip="Share" payload={payload} />
    </span>
  );
}

/**
 * Share control for an ```app block. Shares the thread's canonical URL only
 * (never clipped HTML), and subscribes to sidebar threads only when sharing
 * is available inside a thread.
 */
export function AppShareButton({
  html,
  target,
  full,
}: {
  html: string;
  target: AnswerTarget;
  full: boolean;
}) {
  const available = useCanShare();
  if (!available || target.kind !== "thread") return null;
  return <AppShareButtonInner html={html} threadId={target.threadId} full={full} />;
}
