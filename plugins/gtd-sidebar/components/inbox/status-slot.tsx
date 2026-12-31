import { SELECTED_TEXT } from "../../hooks/use-thread-selection";
import {
  experimental_ShortcutHint as ShortcutHint,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  useSidebarThreadRowStatus,
  type PluginSidebarThread,
  type PluginSidebarThreadRowStatus,
  type PluginSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import { cn } from "@bb-plugins/ui/utils";
import { Icon } from "../hugeicon";
import { heldLine, heldReason } from "../../lib/held";
import { outranksBlocked } from "../../lib/inbox";
import { relativeTimeLabel } from "../../lib/relative-time";
import { useMinuteClock } from "../../hooks/use-minute-clock";

/**
 * The row's trailing slot: fixed width and right-aligned by default.
 *
 * Fixed rather than intrinsic because the age label's width follows its text —
 * "now" is wider than "7m" — and an intrinsic slot drags whatever sits beside
 * it back and forth, so no two rows agree on a column. The width holds the
 * widest label this sidebar can produce ("now", "59m", "52w"). PR rows
 * override the width to fit the content, keeping the chip 10px from the
 * time or glyph even as that content changes width.
 */
export const STATUS_SLOT_CLASS = "gtd-status-slot flex w-7 shrink-0 items-center justify-end";

/**
 * Status OR age, never both: the glyph already implies the row is current, and
 * the age only earns its place once the thread has nothing to say.
 *
 * The glyph is bb's own, so the two lists in one window share one vocabulary,
 * and a status another plugin sets on the row (drafts, workflows) shows here
 * as it does in bb's list; the glyph applies bb's rule for which of the two
 * wins. `thread.indicator` is already resolved through bb's precedence, so
 * this does not re-resolve it.
 */
export function StatusOrTime({
  thread,
  isUnread = thread.isUnread,
  shortcut = null,
  isBlocked = false,
  isCompactViewport = false,
}: {
  thread: PluginSidebarThread;
  /** Includes unread descendants while the family is collapsed. */
  isUnread?: boolean;
  /** bb's jump key for this row while the command modifier is held. */
  shortcut?: PluginSidebarThreadShortcut | null;
  /** The row's own thread marked itself blocked, whichever thread the slot draws. */
  isBlocked?: boolean;
  /** A phone, where the age has to read at arm's length. */
  isCompactViewport?: boolean;
}) {
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  if (shortcut) return <ShortcutPill shortcut={shortcut} />;
  const held = heldReason(thread);
  if (held !== undefined) {
    // bb's clock, over a status another plugin sets, with bb's reason for its general label.
    return (
      <>
        <span aria-hidden className="flex">
          <ThreadStatusGlyph indicator="queued-waiting" size="compact" />
        </span>
        <span className="sr-only">{heldLine(held)}</span>
      </>
    );
  }
  // The row's description says it with the reason (thread-row-frame).
  if (isBlocked && !outranksBlocked(thread)) {
    return <Icon name="Blocked" className="size-3.5 text-muted-foreground" aria-hidden />;
  }
  if (drawsStatusGlyph(thread, rowStatus)) {
    return <ThreadStatusGlyph indicator={thread.indicator} rowStatus={rowStatus} size="compact" />;
  }
  if (isUnread) return <ThreadStatusGlyph indicator="unread-success" size="compact" />;
  return <AgeLabel at={thread.latestAttentionAt} isCompactViewport={isCompactViewport} />;
}

/**
 * Whether a glyph other than the unread dot speaks for the row. The dot alone
 * leaves the slot to the unread rule, so a collapsed family's unread
 * descendants still draw it. "none" is the only kind without a glyph: bb's
 * glyph draws any kind bb reports, including ones newer than this plugin.
 */
function drawsStatusGlyph(
  thread: PluginSidebarThread,
  rowStatus: PluginSidebarThreadRowStatus | null,
): boolean {
  return (
    rowStatus !== null || (thread.indicator !== "none" && thread.indicator !== "unread-success")
  );
}

/**
 * The ids a row's link names as its description, so a screen reader hears the
 * row's status, age or wake time after its title, and "Unread response" once.
 * Where the slot draws the unread dot, the row's unread note stands in for it:
 * the note says the same, or says the unread work sits in collapsed subthreads.
 */
export function useRowDescribedBy(
  statusId: string,
  unreadId: string,
  {
    thread,
    isUnread,
    shortcut,
  }: {
    /** The thread the slot draws: a collapsed family's loudest member. */
    thread: PluginSidebarThread;
    /** Includes unread descendants while the family is collapsed. */
    isUnread: boolean;
    shortcut: PluginSidebarThreadShortcut | null;
  },
): string {
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  if (!isUnread) return statusId;
  const slotDrawsDot = shortcut === null && !drawsStatusGlyph(thread, rowStatus);
  return slotDrawsDot ? unreadId : `${statusId} ${unreadId}`;
}

/**
 * Reads the minute clock itself, so a tick re-renders the ages, not the rows.
 * On a read row the age is the only signal left, so it reads at full muted
 * tone on desktop (WCAG AA on the sidebar ground); a phone lifts it further,
 * to the readback tier, for arm's length.
 */
function AgeLabel({ at, isCompactViewport }: { at: number; isCompactViewport: boolean }) {
  const now = useMinuteClock();
  return (
    <span
      className={cn(
        "tabular-nums text-2xs",
        isCompactViewport ? "text-readback-foreground" : "text-muted-foreground",
        SELECTED_TEXT,
      )}
    >
      {relativeTimeLabel(at, now)}
    </span>
  );
}

/**
 * The jump key bb assigned to the row, drawn in the trailing slot while the
 * command modifier is held. It takes the status slot rather than adding a
 * column: the key is only there for the moment the user is about to press it,
 * and bb's own row swaps its trailing cell the same way.
 */
export function ShortcutPill({ shortcut }: { shortcut: PluginSidebarThreadShortcut }) {
  // The row already names its key through aria-keyshortcuts.
  return (
    <span aria-hidden className="pointer-events-none inline-flex shrink-0">
      <ShortcutHint shortcut={shortcut} />
    </span>
  );
}
