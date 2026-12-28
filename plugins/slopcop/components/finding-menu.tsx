import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import { findingKey, type ReviewComment } from "../lib/feedback-contract";
import { PriorityGlyph } from "./glyphs";
import { findingLocation, splitTags } from "./review-comment";

export type ReviewOutline = { anchor: string; findings: ReviewComment[] };

export function findingAnchor(anchor: string, item: ReviewComment) {
  return `${anchor}-${findingKey(item) || item.url || "unlinked"}`;
}

/** Focus follows the scroll, so the finding is marked and Tab continues from it. */
export function jumpTo(id: string) {
  const target = document.getElementById(id);
  target?.scrollIntoView?.({ block: "start" });
  target?.focus({ preventScroll: true });
}

/** The way to each finding where there is no room for the rail that lists them. */
export function FindingMenu({ anchor, findings }: ReviewOutline) {
  if (!findings.length) return null;
  const label = findings.length === 1 ? "1 finding" : `${findings.length} findings`;
  // The menu gives focus back as it closes, so jump once it has.
  const jump = (id: string) => () => requestAnimationFrame(() => jumpTo(id));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          tone="muted"
          size="sm"
          aria-label="Jump to finding"
          className="gap-1.5 px-2 text-xs max-md:size-11 max-md:px-0 pointer-coarse:h-11 pointer-coarse:min-w-11"
        >
          <Icon name="ListView" className="size-4" aria-hidden />
          <span className="max-md:hidden">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        mobileTitle="Jump to finding"
        className="max-h-80 w-80 max-w-full overflow-y-auto [scrollbar-width:none] max-md:max-h-none max-md:w-full [&::-webkit-scrollbar]:hidden"
      >
        <DropdownMenuItem onSelect={jump(anchor)}>
          <Icon name="ArrowUp" className="text-muted-foreground" aria-hidden />
          Back to top
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {findings.map((item) => {
          const location = findingLocation(item);
          const target = findingAnchor(anchor, item);
          return (
            <DropdownMenuItem key={target} textValue={location} onSelect={jump(target)}>
              <PriorityGlyph priority={splitTags(item).priority} />
              <TruncateStart className="min-w-0 font-mono text-xs">{location}</TruncateStart>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
