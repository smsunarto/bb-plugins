import { createContext, useContext, useMemo, type ReactNode } from "react";
import { experimental_useThread as useThread, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { ShareIcon, useShareAction } from "@bb-plugins/ui/share-button";
import { canShare, resolveHttpShareUrl, type SharePayload } from "@bb-plugins/ui/lib/native-shell";
import { appTitle } from "./appDocument";
import { IconButton, type IconButtonProps } from "./components/iconButton";
import type { AnswerTarget } from "./LiveUi";

/**
 * True inside a top-level titled Card that already owns Share for its surface,
 * so inner Code/Snippet/Logs blocks do not render a second Share button.
 */
const CardShareContext = createContext(false);

/** Memoized per-mount read of share capability. */
function useCanShare(): boolean {
  return useMemo(() => canShare(), []);
}

/**
 * Share `title` with the canonical http(s) URL of the block's own runtime
 * `threadId`, or `null` without a title or URL. Reads that one thread, not the
 * whole sidebar, and shares only a thread the sidebar would list (visible, not
 * archived). Never falls back to another thread, so hidden side-chat threads,
 * archived threads, and gallery previews hide Share.
 */
function useThreadSharePayload(title: string | null, threadId: string): SharePayload | null {
  const { thread } = useThread(threadId);
  const navigate = useBbNavigate();
  const listed = thread !== null && thread.visibility === "visible" && thread.archivedAt === null;
  const href = useMemo(
    () => (listed ? navigate.experimental_threadHref(threadId) : undefined),
    [listed, navigate, threadId],
  );
  return useMemo(() => {
    const url = resolveHttpShareUrl(href);
    return title && url !== undefined ? { title, url } : null;
  }, [title, href]);
}

/**
 * An icon-only Share control composing `IconButton`, the shared `ShareIcon`,
 * and `useShareAction`. Hidden when sharing is unavailable, when an enclosing
 * titled Card owns Share, or when the fitted payload has neither text nor an
 * http(s) URL. Stays mounted while hidden, so a pending share outlives a flip.
 */
export function ShareActionButton({
  tooltip = "Share",
  payload,
  ...props
}: Omit<IconButtonProps, "children" | "onClick" | "tooltipLayer"> & {
  payload: SharePayload | null | undefined;
}) {
  const suppressed = useContext(CardShareContext);
  const onShare = useShareAction(suppressed ? null : payload);
  if (onShare === null) return null;
  return (
    <IconButton tooltip={tooltip} onClick={onShare} {...props}>
      <ShareIcon />
    </IconButton>
  );
}

interface CardShareProps {
  title: string | null;
  heading: ReactNode;
  children: ReactNode;
}

/** A Card's heading row with its Share, and the context that hides inner Share buttons. */
function CardShareFrame({
  title,
  heading,
  payload,
  children,
}: CardShareProps & { payload: SharePayload | null }) {
  return (
    <>
      {title ? (
        <div className="flex min-w-0 items-start justify-between gap-2">
          {heading}
          <ShareActionButton label={`Share ${title}`} payload={payload} className="shrink-0" />
        </div>
      ) : null}
      <CardShareContext value={payload !== null}>{children}</CardShareContext>
    </>
  );
}

function SubscribedCardShare({ threadId, ...props }: CardShareProps & { threadId: string }) {
  const payload = useThreadSharePayload(props.title, threadId);
  return <CardShareFrame {...props} payload={payload} />;
}

/**
 * Renders a top-level Card's optional heading + Share button and provides a
 * boolean `CardShareContext` synchronously. Branches only on `useCanShare()`
 * and `threadId !== null` (both fixed for a Card mount), so title changes
 * never remount `children`. Subscribes once per Card when sharing is available
 * inside a thread, regardless of title or inner block count.
 */
export function CardShare({ threadId, ...props }: CardShareProps & { threadId: string | null }) {
  const available = useCanShare();
  if (!available || threadId === null) return <CardShareFrame {...props} payload={null} />;
  return <SubscribedCardShare {...props} threadId={threadId} />;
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
      <ShareActionButton
        label="Share app"
        payload={payload}
        className={full ? "pointer-coarse:size-11" : undefined}
      />
    </span>
  );
}

/**
 * Share control for an ```app block. Shares the thread's canonical URL only
 * (never clipped HTML), and reads its thread only when sharing is available
 * inside a thread.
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
