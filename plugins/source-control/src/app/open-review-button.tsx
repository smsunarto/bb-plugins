/** The one "Open review" button, so every surface that opens a Change's review looks the same. */
import type { ChangeKey } from "../core/ids.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cx } from "./format.ts";
import { useOpenReview } from "./open-review.ts";
import { CARD_ACTION_CLASS } from "./ui.tsx";

/**
 * "Open review" on a card or tab: the Change's review beside the thread, on
 * the page where there is no side panel. One look wherever a Change opens.
 */
export function OpenReviewButton({
  threadId,
  changeKey,
  className = CARD_ACTION_CLASS,
}: {
  threadId: string;
  changeKey: ChangeKey;
  /** A card's action row by default; a header passes its own sizing. */
  className?: string;
}) {
  const openReview = useOpenReview(threadId);
  return (
    <CompactButton
      size="sm"
      variant="default"
      data-testid="sc-open-review"
      onClick={() => openReview({ key: changeKey })}
      className={cx(className, "gap-2 pointer-coarse:min-h-11")}
    >
      <Icon name="FileDiff" aria-hidden className="size-3.5 shrink-0" />
      Open review
    </CompactButton>
  );
}
