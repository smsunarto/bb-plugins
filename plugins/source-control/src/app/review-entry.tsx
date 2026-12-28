/**
 * The Source Control nav panel's parts: the review page, the Changes nav as
 * its sidebar, the nav badge, which keeps the page's rows current while it is
 * closed, and the page title, which reads only what the page has cached.
 */
import {
  experimental_useAppPanel as useAppPanel,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
} from "@get-bb/plugin-sdk/app";
import { useSidebarColumnFill } from "@bb-plugins/ui/sidebar-fill";
import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { parseReviewPath } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useKeepPageOnEscape } from "./escape.ts";
import { ChangesList } from "./page/changes-nav.tsx";
import { ReviewPage } from "./page/review-page.tsx";
import { useWarmList } from "./page/sources.ts";
import { SourceControlTooltips } from "./ui.tsx";

type PanelProps = { subPath: string };

/** Set once a browser has shown the page. */
export const STARTED_CLOSED = "bb.source-control.sidebar-started-closed";
/** Whether this is not a browser's first visit; where nothing can be stored, bb's own default stands. */
function startedClosed(): boolean {
  try {
    return localStorage.getItem(STARTED_CLOSED) !== null;
  } catch {
    return true;
  }
}

/**
 * bb opens a page's sidebar at half the page the first time it is shown. The
 * header already says what the sidebar holds, so this closes it that once per
 * browser; from then on bb's remembered state is the reader's. A phone's
 * drawer starts closed by itself. workaround:source-control/sidebar-starts-closed
 */
function useSidebarStartsClosed() {
  const compact = useIsCompactViewport();
  const panel = useAppPanel();
  const [opened, afterOpening] = useReducer(() => true, false);
  useLayoutEffect(() => {
    if (compact || startedClosed()) return;
    // bb opens it in a layout effect that runs after this page's own: a second pass, still
    // before paint, comes after that.
    if (!opened) {
      afterOpening();
      return;
    }
    try {
      // Recorded first: where nothing can be kept, closing it would repeat at every visit.
      localStorage.setItem(STARTED_CLOSED, "1");
      if (!panel.close()) localStorage.removeItem(STARTED_CLOSED);
    } catch {
      // Nothing kept: bb's own default stands.
    }
  }, [opened, compact, panel]);
}

/** The nav panel's page: the selected Change's review. Escape never leaves it. */
export function ReviewPanel({ subPath }: PanelProps) {
  useKeepPageOnEscape();
  useSidebarStartsClosed();
  return (
    <SourceControlTooltips>
      <ReviewPage subPath={subPath} />
    </SourceControlTooltips>
  );
}

/**
 * The nav panel's sidebar: the Changes nav. In a phone drawer it fills the column and scrolls its
 * own list, so its footer sits at the screen's edge rather than above the home indicator's strip.
 */
export function ReviewSidebar({ subPath }: PanelProps) {
  const compact = useIsCompactViewport();
  const root = useRef<HTMLDivElement>(null);
  useSidebarColumnFill(root, compact);
  return (
    <SourceControlTooltips>
      <div ref={root} className="flex min-h-0 min-w-0 flex-col">
        <ChangesList subPath={subPath} drawer={compact} />
      </div>
    </SourceControlTooltips>
  );
}

const NO_KEYS: readonly string[] = [];

/**
 * Reviews the reader is asked for, counted by the always-mounted hook that
 * keeps the page's rows current. It shows only after the page has been opened.
 */
export function useReviewBadge() {
  const asked = useWarmList();
  if (asked === 0) return null;
  return {
    count: asked,
    tone: "warning" as const,
    label: asked === 1 ? "1 review requested" : `${asked} reviews requested`,
  };
}

/** Give the title in the page its repository context in bb's breadcrumb. */
export function useReviewTitle({ subPath }: PanelProps) {
  const key = useMemo(() => parseReviewPath(subPath).key, [subPath]);
  const detail = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeDetail",
    keys: key ? [key] : NO_KEYS,
    enabled: false,
  });
  const row = key ? detail.data?.[key] : undefined;
  if (row?.state !== "change") return null;
  return { title: row.row.repo };
}
