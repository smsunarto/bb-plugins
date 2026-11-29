import { createContext, useContext, useEffect, useMemo } from "react";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
} from "@get-bb/plugin-sdk/app";
import { ShareIcon, useShareAction } from "@/components/ui/share-button";
import { canShare, resolveHttpShareUrl, type SharePayload } from "@/lib/native-shell";
import { appTitle } from "./appDocument";
import { IconButton, type IconButtonProps } from "./components/iconButton";

/**
 * True inside a top-level titled Card that already owns Share for its surface,
 * so inner Code/Snippet/Logs blocks do not render a second Share button.
 */
export const CardShareContext = createContext(false);

/** Memoized per-mount read of share capability. */
export function useCanShare(): boolean {
  return useMemo(() => canShare(), []);
}

function usePageThreadShareUrl(): string | undefined {
  const { threadId } = useBbContext();
  const { threads } = useSidebarThreads();
  return useMemo(() => {
    if (!threadId) return undefined;
    const thread = threads.find((candidate) => candidate.id === threadId);
    return resolveHttpShareUrl(thread?.href);
  }, [threadId, threads]);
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

function CardShareButtonInner({
  title,
  onShareableChange,
}: {
  title: string;
  onShareableChange: (shareable: boolean) => void;
}) {
  const threadUrl = usePageThreadShareUrl();
  const payload = useMemo(
    () => (threadUrl === undefined ? null : { title, url: threadUrl }),
    [title, threadUrl],
  );
  const onShare = useShareAction(payload);
  const shareable = onShare !== null;
  useEffect(() => {
    onShareableChange(shareable);
  }, [onShareableChange, shareable]);
  if (onShare === null) return null;
  return (
    <IconButton label={`Share ${title}`} tooltip="Share" onClick={onShare} className="shrink-0">
      <ShareIcon />
    </IconButton>
  );
}

/**
 * Share control for a top-level titled Card. Subscribes to sidebar threads only
 * when sharing is available inside a thread, never for untitled cards or plain blocks.
 */
export function CardShareButton({
  title,
  enabled,
  onShareableChange,
}: {
  title: string;
  enabled: boolean;
  onShareableChange: (shareable: boolean) => void;
}) {
  if (!enabled) return null;
  return <CardShareButtonInner title={title} onShareableChange={onShareableChange} />;
}

function AppShareButtonInner({ html, full }: { html: string; full: boolean }) {
  const threadUrl = usePageThreadShareUrl();
  const payload = useMemo(
    () => (threadUrl === undefined ? null : { title: appTitle(html) || "App", url: threadUrl }),
    [html, threadUrl],
  );
  const onShare = useShareAction(payload);
  if (onShare === null) return null;
  return (
    <span className="inline-flex" title={full ? "Share app" : undefined}>
      <IconButton label="Share app" tooltip="Share" onClick={onShare}>
        <ShareIcon />
      </IconButton>
    </span>
  );
}

/**
 * Share control for an ```app block. Shares the page thread's canonical URL
 * only (never clipped HTML), and subscribes to sidebar threads only when
 * sharing is available.
 */
export function AppShareButton({ html, full }: { html: string; full: boolean }) {
  const available = useCanShare();
  if (!available) return null;
  return <AppShareButtonInner html={html} full={full} />;
}
