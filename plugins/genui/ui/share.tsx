import { createContext, useContext, useMemo } from "react";
import { experimental_useSidebarThreads as useSidebarThreads } from "@get-bb/plugin-sdk/app";
import { ShareIcon, useShareAction } from "@/components/ui/share-button";
import { canShare, resolveHttpShareUrl, type SharePayload } from "@/lib/native-shell";
import { appTitle } from "./appDocument";
import { IconButton, type IconButtonProps } from "./components/iconButton";
import type { AnswerTarget } from "./LiveUi";

/**
 * Runtime `threadId` of an enclosing top-level titled Card, or `null` when
 * outside one. Inner Code/Snippet/Logs blocks suppress their own Share button
 * when that enclosing Card resolves a shareable thread URL.
 */
export const CardShareContext = createContext<string | null>(null);

/** Memoized per-mount read of share capability. */
export function useCanShare(): boolean {
  return useMemo(() => canShare(), []);
}

/**
 * Resolve a thread's canonical http(s) URL from `PluginSidebarThread.href` for
 * the block's own runtime `threadId`. Never falls back to another thread, so
 * hidden side-chat threads, archived threads, and gallery previews hide Share.
 */
function useThreadShareUrl(threadId: string | null): string | undefined {
  const { threads } = useSidebarThreads();
  return useMemo(() => {
    if (threadId === null) return undefined;
    const thread = threads.find((candidate) => candidate.id === threadId);
    return resolveHttpShareUrl(thread?.href);
  }, [threadId, threads]);
}

function useThreadSharePayload(title: string, threadId: string | null): SharePayload | null {
  const url = useThreadShareUrl(threadId);
  return useMemo(() => (url === undefined ? null : { title, url }), [title, url]);
}

type ShareActionButtonProps = Omit<IconButtonProps, "children" | "onClick" | "tooltipLayer"> & {
  payload: SharePayload | null | undefined;
};

function ShareActionButtonCore({
  label,
  tooltip = "Share",
  payload,
  className,
  ...props
}: ShareActionButtonProps) {
  const onShare = useShareAction(payload);
  if (onShare === null) return null;
  return (
    <IconButton label={label} tooltip={tooltip} onClick={onShare} className={className} {...props}>
      <ShareIcon />
    </IconButton>
  );
}

function CardScopedShareActionButton({
  cardThreadId,
  ...rest
}: ShareActionButtonProps & { cardThreadId: string }) {
  const cardOwnsShare = useThreadShareUrl(cardThreadId) !== undefined;
  if (cardOwnsShare) return null;
  return <ShareActionButtonCore {...rest} />;
}

/**
 * An icon-only Share control composing `IconButton`, the shared `ShareIcon`,
 * and `useShareAction`. Hidden when sharing is unavailable, when an enclosing
 * titled Card owns Share, or when the fitted payload has neither text nor an
 * http(s) URL.
 */
export function ShareActionButton(props: ShareActionButtonProps) {
  const cardThreadId = useContext(CardShareContext);
  const available = useCanShare();
  if (!available) return null;
  if (cardThreadId !== null) {
    return <CardScopedShareActionButton cardThreadId={cardThreadId} {...props} />;
  }
  return <ShareActionButtonCore {...props} />;
}

function CardHeaderShareInner({ title, threadId }: { title: string; threadId: string }) {
  const payload = useThreadSharePayload(title, threadId);
  return (
    <ShareActionButton
      label={`Share ${title}`}
      tooltip="Share"
      payload={payload}
      className="shrink-0"
    />
  );
}

/**
 * Renders the Share button in a top-level titled Card header. Subscribes to
 * sidebar threads only when sharing is available inside a thread.
 */
export function CardHeaderShare({ title, threadId }: { title: string; threadId: string | null }) {
  const available = useCanShare();
  if (!available || threadId === null) return null;
  return <CardHeaderShareInner title={title} threadId={threadId} />;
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
