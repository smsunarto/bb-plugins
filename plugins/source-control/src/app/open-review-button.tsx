/** The one "Open review" button, so every surface that opens a Change's review looks the same. */
import type { ChangeKey } from "../core/ids.ts";
import { CompactButton } from "./components/ui/button.tsx";
import { cx } from "./format.ts";
import { useOpenReview } from "./open-review.ts";
import { CARD_ACTION_CLASS, HEADER_ACTION_CLASS } from "./ui.tsx";

/**
 * "Open review" on a card or tab: the Change's review beside the thread, on
 * the page where there is no side panel. One look wherever a Change opens.
 */
export function OpenReviewButton({
  threadId,
  changeKey,
  fill = true,
}: {
  threadId: string;
  changeKey: ChangeKey;
  /** Share a card's action row; false keeps it to its label's width, as in a header. */
  fill?: boolean;
}) {
  const openReview = useOpenReview(threadId);
  return (
    <CompactButton
      size="sm"
      variant="default"
      data-testid="sc-open-review"
      onClick={() => openReview({ key: changeKey })}
      className={cx(fill ? CARD_ACTION_CLASS : HEADER_ACTION_CLASS, "gap-2")}
    >
      Open review
    </CompactButton>
  );
}
