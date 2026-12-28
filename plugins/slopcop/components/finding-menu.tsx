import { useRef, useState } from "react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
} from "@bb-plugins/ui/select";
import { Icon } from "@bb-plugins/ui/icon";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import { findingKey, type ReviewComment } from "../lib/feedback-contract";
import { findingLocation, PriorityBadge, splitTags } from "./review-comment";

export type ReviewOutline = { anchor: string; findings: ReviewComment[] };

export function findingAnchor(anchor: string, item: ReviewComment) {
  return `${anchor}-${findingKey(item) || item.url || "unlinked"}`;
}

export function FindingMenu({ anchor, findings }: ReviewOutline) {
  const destination = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  function jump(id: string) {
    destination.current = document.getElementById(id);
    destination.current?.scrollIntoView?.({ block: "start" });
  }

  if (!findings.length) return null;
  return (
    <Select
      open={open}
      value=""
      onValueChange={jump}
      onOpenChange={(next) => {
        if (next) destination.current = null;
        setOpen(next);
      }}
    >
      <SelectTrigger
        aria-label="Jump to finding"
        title="Jump to finding"
        className="h-8 w-fit gap-1.5 border-0 shadow-none hover:bg-state-hover @max-[42rem]/reader:w-11 @max-[42rem]/reader:justify-center @max-[42rem]/reader:px-0 @max-[42rem]/reader:[&>span]:hidden"
      >
        <Icon name="ListView" className="size-4 text-muted-foreground" aria-hidden />
        <span className="whitespace-nowrap text-muted-foreground">
          {findings.length === 1 ? "1 finding" : `${findings.length} findings`}
        </span>
      </SelectTrigger>
      <SelectContent
        align="end"
        className="w-80 max-w-full [scrollbar-width:none] max-md:w-full [&::-webkit-scrollbar]:hidden"
        onCloseAutoFocus={(event) => {
          if (destination.current) {
            event.preventDefault();
            destination.current.focus({ preventScroll: true });
          }
        }}
      >
        <SelectGroup>
          <SelectItem value={anchor} className="max-md:min-h-11 pointer-coarse:min-h-11">
            <span className="flex items-center gap-2">
              <Icon name="ArrowUp" className="size-4" aria-hidden />
              Back to top
            </span>
          </SelectItem>
          <SelectSeparator />
          {open &&
            findings.map((item, index) => {
              const location = findingLocation(item);
              const { priority, category } = splitTags(item);
              const target = findingAnchor(anchor, item);
              return (
                <SelectItem
                  key={target}
                  value={target}
                  textValue={location}
                  aria-label={`${index + 1}. ${location}`}
                  className="max-md:min-h-11 pointer-coarse:min-h-11"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <PriorityBadge priority={priority} category={category} />
                    <TruncateStart className="min-w-0 font-mono text-xs">{location}</TruncateStart>
                  </span>
                </SelectItem>
              );
            })}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
