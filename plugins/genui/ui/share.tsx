import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  experimental_useSidebarThreads as useSidebarThreads,
  useBbContext,
} from "@get-bb/plugin-sdk/app";
import { ShareButton, type ShareButtonProps } from "@/components/ui/share-button";
import {
  canShare,
  fitSharePayload,
  resolveHttpShareUrl,
  type SharePayload,
} from "@/lib/native-shell";
import { cn } from "@/lib/utils";
import { WithTooltip } from "./components/iconButton";

/**
 * True inside a top-level titled Card that already owns Share for its surface,
 * so inner Code/Snippet/Logs blocks do not render a second Share button.
 */
export const CardShareContext = createContext(false);

const PageThreadShareUrlContext = createContext<string | undefined>(undefined);

/** Memoized per-mount read of share capability (backing `canShare()` is cached too). */
export function useCanShare(): boolean {
  return useMemo(() => canShare(), []);
}

function usePageThreadShareUrlValue(): string | undefined {
  const { threadId } = useBbContext();
  const { threads } = useSidebarThreads();
  return useMemo(() => {
    if (!threadId) return undefined;
    const thread = threads.find((candidate) => candidate.id === threadId);
    return resolveHttpShareUrl(thread?.href);
  }, [threadId, threads]);
}

function PageThreadShareSubscriber({ children }: { children: ReactNode }) {
  const url = usePageThreadShareUrlValue();
  return <PageThreadShareUrlContext value={url}>{children}</PageThreadShareUrlContext>;
}

/**
 * Resolves the active page thread's canonical http(s) URL from
 * `PluginSidebarThread.href` once per UI block, only when sharing is available.
 */
export function PageThreadShareProvider({ children }: { children: ReactNode }) {
  const available = useCanShare();
  if (!available) return <>{children}</>;
  return <PageThreadShareSubscriber>{children}</PageThreadShareSubscriber>;
}

/** The active page thread's canonical http(s) URL from `PluginSidebarThread.href`. */
export function usePageThreadShareUrl(): string | undefined {
  return useContext(PageThreadShareUrlContext);
}

/**
 * An icon-only Share control built on the shared kit `ShareButton`, sized and
 * styled to match neighbouring genui `IconButton` Copy/Download controls.
 * Hidden when sharing is unavailable, when an enclosing titled Card owns Share,
 * or when the fitted payload has neither non-empty text nor a valid http(s) URL.
 */
export function ShareActionButton({
  label,
  tooltip = "Share",
  tooltipLayer,
  payload,
  className,
  ...props
}: Omit<ShareButtonProps, "variant" | "size" | "tone" | "children"> & {
  label: string;
  tooltip?: ReactNode;
  tooltipLayer?: string;
}) {
  const suppressed = useContext(CardShareContext);
  const available = useCanShare();
  const fitted = useMemo(
    () => (!suppressed && available && payload ? fitSharePayload(payload) : null),
    [suppressed, available, payload],
  );
  if (fitted === null) return null;
  return (
    <WithTooltip tip={tooltip} layer={tooltipLayer}>
      <ShareButton
        label={label}
        payload={fitted}
        variant="ghost"
        size="icon"
        iconClassName="size-3.5"
        className={cn(
          "size-6 text-muted-foreground [&_[data-icon-root]]:size-3.5 [&_svg]:size-3.5",
          className,
        )}
        {...props}
      />
    </WithTooltip>
  );
}

function AppShareButtonInner({ title, full }: { title: string; full: boolean }) {
  const threadUrl = usePageThreadShareUrlValue();
  const payload = useMemo(
    () => (threadUrl !== undefined ? fitSharePayload({ title, url: threadUrl }) : null),
    [title, threadUrl],
  );
  if (payload === null) return null;
  return (
    <span className="inline-flex" title={full ? "Share app" : undefined}>
      <ShareActionButton label="Share app" tooltip="Share" payload={payload} />
    </span>
  );
}

/**
 * Share control for an ```app block. Shares the page thread's canonical URL
 * only (never clipped HTML), and subscribes to sidebar threads only when
 * sharing is available.
 */
export function AppShareButton({ title, full }: { title: string; full: boolean }) {
  const available = useCanShare();
  if (!available) return null;
  return <AppShareButtonInner title={title} full={full} />;
}

export type { SharePayload };
