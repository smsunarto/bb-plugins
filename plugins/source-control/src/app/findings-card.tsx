/**
 * The Change's findings as the thread tab's card and the chat's card list
 * them (board B): one line each, in the rail's order, with the checkboxes
 * the review page's rail and annotations share, since all read the one keyed
 * `reviewForChange` entry. Five lines, then "Show all N". "Fix N selected"
 * sends the checked ones to the card's own thread.
 */
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { memo, useCallback, useMemo, useState } from "react";
import type { ChangeKey } from "../core/ids.ts";
import type { ForgeState } from "../core/status.ts";
import type { ReviewItem } from "../core/items.ts";
import { cx } from "./format.ts";
import { useOpenReview } from "./open-review.ts";
import { useChangeReview, useReviewActions, type ReviewActions } from "./review-data.ts";
import {
  countLabel,
  itemTitle,
  latestBatch,
  placeLabel,
  railOrder,
  type StableReview,
} from "./review-model.ts";
import { Checkbox, FixingMark, PriorityChip } from "./review-ui.tsx";
import {
  COARSE_ICON_TARGET_CLASS,
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  Hint,
  INLINE_HIT_CLASS,
  RETRY_ROW_CLASS,
  RetryButton,
  SECTION_LABEL_CLASS,
  TEXT_LINK,
} from "./ui.tsx";
import { BatchLine, useFixSelected, type FixSelected } from "./send.tsx";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { FieldError } from "@bb-plugins/ui/field";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** How many lines a card shows before "Show all N". Board B shows four and says no more. */
export const CARD_ROWS = 5;

const FindingRow = memo(function FindingRow({
  item,
  checked,
  fixing,
  onToggle,
  onOpen,
}: {
  item: ReviewItem;
  checked: boolean;
  fixing: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onOpen: (item: ReviewItem) => void;
}) {
  const title = itemTitle(item);
  return (
    <Item
      asChild
      size="row"
      className={cx("min-w-0", COARSE_ROW_CLASS)}
      data-testid="sc-finding"
      data-item={item.id}
    >
      <li>
        {fixing ? (
          <Hint label="Agent working">
            <span className="flex">
              <FixingMark />
            </span>
          </Hint>
        ) : (
          <Checkbox
            checked={checked}
            label={title}
            testId="sc-finding-check"
            onChange={(next) => onToggle(item.id, next)}
          />
        )}
        {item.priority !== null ? <PriorityChip priority={item.priority} /> : null}
        <button
          type="button"
          onClick={() => onOpen(item)}
          title={title}
          className={cx(
            "min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-start text-xs leading-4 hover:underline",
            COARSE_ROW_CLASS,
            item.priority !== null && item.priority >= 2
              ? "text-muted-foreground"
              : "text-foreground",
          )}
        >
          {title}
        </button>
        <span className="shrink-0 font-mono text-[11px] leading-4 text-(--tertiary-foreground)">
          {placeLabel(item.anchor)}
        </span>
      </li>
    </Item>
  );
});

/** The items in the rail's order: the first five, or all of them once asked. */
export function FindingList({
  threadId,
  changeKey,
  stable,
  actions,
  className,
}: {
  /** The thread whose side panel a finding's review opens in. */
  threadId: string;
  changeKey: ChangeKey;
  stable: StableReview;
  actions: ReviewActions;
  className?: string;
}) {
  const openReview = useOpenReview(threadId);
  const [all, setAll] = useState(false);
  const items = useMemo(() => railOrder(stable.items), [stable.items]);
  const onToggle = useCallback(
    (id: string, checked: boolean) => actions.setSelected([id], checked),
    [actions],
  );
  const onOpen = useCallback(
    (item: ReviewItem) =>
      openReview({ key: changeKey, tab: "files", path: item.anchor.path, line: item.anchor.line }),
    [openReview, changeKey],
  );
  const shown = all ? items : items.slice(0, CARD_ROWS);
  return (
    <div className={cx("flex min-w-0 flex-col", className)}>
      <ul className="m-0 -mx-2 flex list-none flex-col p-0">
        {shown.map((item) => (
          <FindingRow
            key={item.id}
            item={item}
            checked={stable.selected.has(item.id)}
            fixing={stable.fixing.has(item.id)}
            onToggle={onToggle}
            onOpen={onOpen}
          />
        ))}
      </ul>
      {items.length > CARD_ROWS ? (
        <Button
          variant="link"
          size="sm"
          data-testid="sc-findings-more"
          onClick={() => setAll((value) => !value)}
          className={cx(TEXT_LINK, "relative h-6 self-start", INLINE_HIT_CLASS)}
        >
          {all ? "Show fewer" : `Show all ${items.length}`}
        </Button>
      ) : null}
    </div>
  );
}

/** "Fix 2 selected"; drawn by each card in its own style. */
export function fixLabel(fix: FixSelected): string {
  if (fix.pending) return "Sending…";
  return fix.count > 0 ? `Fix ${fix.count} selected` : "Fix selected";
}

/** The findings could not be read: why, and Retry. */
export function FindingsError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div
      role="alert"
      className={cx(
        "flex min-w-0 items-center gap-2 text-xs text-muted-foreground",
        RETRY_ROW_CLASS,
      )}
    >
      <span className="min-w-0 truncate" title={error}>
        Couldn't read the findings. {error}
      </span>
      <RetryButton pending={false} onClick={retry} name="Retry reading the findings" />
    </div>
  );
}

export const FindingsCard = memo(function FindingsCard({
  changeKey,
  threadId,
  head,
  forge,
  visible,
}: {
  changeKey: ChangeKey;
  /** This tab's thread: "Fix N selected" sends here. */
  threadId: string;
  head: string | null;
  /** The thread's pull request read, which GitHub's comments arrive with. */
  forge: ForgeState["state"];
  visible: boolean;
}) {
  const { review, stable, error, refetch } = useChangeReview(changeKey, visible);
  const actions = useReviewActions(changeKey);
  const openReview = useOpenReview(threadId);
  const fix = useFixSelected(changeKey, stable, head, threadId);
  const items = stable.items;
  if (error) return <FindingsError error={error} retry={refetch} />;
  const waiting =
    !review ||
    (review.forge.at === null && !review.forge.problem && (forge === "unread" || forge === "read"));
  if (items.length === 0)
    return waiting ? (
      <Skeleton aria-busy="true" aria-label="Reading the findings" className="h-9 rounded-lg" />
    ) : null;
  const open = items.filter((item) => !stable.fixing.has(item.id));
  const unchecked = open.filter((item) => !stable.selected.has(item.id));
  const batch = latestBatch(stable.batches);
  return (
    <section
      aria-label="Findings"
      data-testid="sc-findings-card"
      className="flex min-w-0 flex-col overflow-clip rounded-lg border border-solid border-border"
    >
      <div className="flex min-w-0 items-center gap-2 px-3 pt-2 pb-1">
        <h2 className={cx(SECTION_LABEL_CLASS, "min-w-0 flex-1 truncate")}>{countLabel(items)}</h2>
        {open.length > 0 ? (
          <Button
            variant="link"
            size="sm"
            data-testid="sc-findings-select-all"
            onClick={() =>
              unchecked.length > 0
                ? actions.setSelected(
                    unchecked.map((item) => item.id),
                    true,
                  )
                : actions.setSelected(
                    open.map((item) => item.id),
                    false,
                  )
            }
            className={cx(TEXT_LINK, "relative", INLINE_HIT_CLASS)}
          >
            {unchecked.length > 0 ? "Select all" : "Clear selection"}
          </Button>
        ) : null}
      </div>
      <FindingList
        threadId={threadId}
        changeKey={changeKey}
        stable={stable}
        actions={actions}
        className="px-3 pt-0 pb-1"
      />
      {batch && batch.destination === "agent" ? (
        <div className="flex min-w-0 px-3 pb-2">
          <BatchLine
            changeKey={changeKey}
            batch={batch}
            here={batch.target.kind === "thread" && batch.target.threadId === threadId}
          />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-solid border-border-hairline bg-surface-recessed px-3 py-2">
        <CompactButton
          size="sm"
          variant="outline"
          data-testid="sc-fix-selected"
          className={COARSE_TARGET_CLASS}
          disabled={fix.count === 0 || fix.pending || head === null}
          onClick={fix.fix}
        >
          {fixLabel(fix)}
        </CompactButton>
        {fix.error ? (
          <span className="flex min-w-0 items-center gap-1">
            <FieldError className="min-w-0 truncate" title={fix.error}>
              {fix.error}
            </FieldError>
            <CompactButton
              variant="ghost"
              size="icon-xs"
              tone="muted"
              className={COARSE_ICON_TARGET_CLASS}
              aria-label="Dismiss error"
              onClick={fix.dismissError}
            >
              <Icon name="X" className="size-3" aria-hidden />
            </CompactButton>
          </span>
        ) : null}
        <span className="min-w-0 flex-1" />
        <CompactButton
          size="sm"
          variant="outline"
          onClick={() => openReview({ key: changeKey })}
          className={cx("gap-1", COARSE_TARGET_CLASS)}
        >
          Open review
        </CompactButton>
      </div>
    </section>
  );
});
