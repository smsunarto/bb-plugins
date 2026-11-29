import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
} from "@get-bb/plugin-sdk/app";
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
 * Resolve a thread-link share payload from `PluginSidebarThread.href`.
 * Prefers the block's own runtime `threadId` (for split panes and side chats
 * present in the sidebar), falling back to the active page thread when an
 * embedded fork is not listed in the sidebar.
 */
function useThreadSharePayload(title: string, threadId: string | null): SharePayload | null {
  const { threadId: pageThreadId } = useBbContext();
  const { threads } = useSidebarThreads();
  return useMemo(() => {
    if (threadId === null) return null;
    const thread =
      threads.find((candidate) => candidate.id === threadId) ??
      (pageThreadId ? threads.find((candidate) => candidate.id === pageThreadId) : undefined);
    const url = resolveHttpShareUrl(thread?.href);
    return url === undefined ? null : { title, url };
  }, [title, threadId, pageThreadId, threads]);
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

function TitledCardShareInner({
  title,
  threadId,
  heading,
  children,
}: {
  title: string;
  threadId: string;
  heading: ReactNode;
  children: ReactNode;
}) {
  const payload = useThreadSharePayload(title, threadId);
  return (
    <>
      <div className="flex min-w-0 items-start justify-between gap-2">
        {heading}
        <ShareActionButton
          label={`Share ${title}`}
          tooltip="Share"
          payload={payload}
          className="shrink-0"
        />
      </div>
      <CardShareContext value={payload !== null}>{children}</CardShareContext>
    </>
  );
}

/**
 * Renders a top-level titled Card's heading + Share button and provides
 * `CardShareContext` synchronously (no state or effect round-trip). Subscribes
 * to sidebar threads only when sharing is available inside a thread.
 */
export function TitledCardShare({
  title,
  threadId,
  heading,
  children,
}: {
  title: string;
  threadId: string | null;
  heading: ReactNode;
  children: ReactNode;
}) {
  const available = useCanShare();
  if (!available || threadId === null) {
    return (
      <>
        <div className="flex min-w-0 items-start justify-between gap-2">{heading}</div>
        {children}
      </>
    );
  }
  return (
    <TitledCardShareInner title={title} threadId={threadId} heading={heading}>
      {children}
    </TitledCardShareInner>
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
