import { memo, useId, useState } from "react";
import { experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import { cn } from "@bb-plugins/ui/utils";
import {
  MAX_NOTE,
  type Feedback,
  type FindingFeedback,
  type ReviewComment,
} from "../lib/feedback-contract";
import { CommentBody, CommentLink } from "./review-markdown";
import { PriorityGlyph } from "./glyphs";
import { recordedPrioritySchema, REVIEW_CATEGORIES, type Priority } from "../lib/types";

type Rating = NonNullable<FindingFeedback["rating"] | Feedback["rating"]>;
type Tone = "good" | "bad" | "mixed";
type Option<T extends Rating> = {
  value: T;
  label: string;
  short?: string;
  icon: string;
  tone: Tone;
};

export const findingOptions: readonly Option<NonNullable<FindingFeedback["rating"]>>[] = [
  { value: "valid", label: "Valid", icon: "Check", tone: "good" },
  {
    value: "false_positive",
    label: "False positive",
    short: "False alarm",
    icon: "X",
    tone: "bad",
  },
  {
    value: "wrong_priority",
    label: "Wrong priority",
    short: "Priority off",
    icon: "ArrowUpDown",
    tone: "mixed",
  },
];

export const reviewOptions: readonly Option<NonNullable<Feedback["rating"]>>[] = [
  { value: "helpful", label: "Helpful", icon: "Check", tone: "good" },
  { value: "mixed", label: "Mixed", icon: "Minus", tone: "mixed" },
  { value: "unhelpful", label: "Unhelpful", icon: "X", tone: "bad" },
];

const INK: Record<Tone, string> = {
  good: "text-success-foreground",
  bad: "text-destructive-text",
  mixed: "text-warning-text",
};
const CHOSEN: Record<Tone, string> = {
  good: "data-[state=on]:bg-success/15 data-[state=on]:text-success-foreground",
  bad: "data-[state=on]:bg-destructive/15 data-[state=on]:text-destructive-text",
  mixed: "data-[state=on]:bg-warning/15 data-[state=on]:text-warning-text",
};

export function RatingGlyph({ rating }: { rating: NonNullable<FindingFeedback["rating"]> }) {
  const option = findingOptions.find((item) => item.value === rating)!;
  return (
    <span title={option.label} className="flex shrink-0">
      <Icon name={option.icon} className={cn("size-3.5", INK[option.tone])} aria-hidden />
      <span className="sr-only">{option.label}</span>
    </span>
  );
}

export function RatingToggle<T extends Rating>({
  label,
  options,
  rating,
  disabled,
  iconClassName = "@max-[26rem]/rating:hidden",
  onChange,
}: {
  label: string;
  options: readonly Option<T>[];
  rating: T | null;
  disabled: boolean;
  /** Where the icons give way to the labels. */
  iconClassName?: string;
  onChange: (rating: T | null) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      spacing={0.5}
      size="sm"
      aria-label={label}
      value={rating ?? ""}
      disabled={disabled}
      onValueChange={(next) => onChange(options.find((item) => item.value === next)?.value ?? null)}
      className="min-w-0 max-w-full @max-[26rem]/rating:flex-1"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          title={option.label}
          aria-label={option.label}
          className={cn(
            "h-7 min-w-11 shrink gap-1.5 px-2 text-xs max-md:min-h-11 pointer-coarse:min-h-11 @max-[26rem]/rating:grow @max-[26rem]/rating:px-1",
            CHOSEN[option.tone],
          )}
        >
          <Icon name={option.icon} aria-hidden className={cn("size-3.5", iconClassName)} />
          {option.short ? (
            <>
              <span className="truncate @max-[22rem]/rating:hidden">{option.label}</span>
              <span className="truncate @min-[22rem]/rating:hidden">{option.short}</span>
            </>
          ) : (
            <span className="truncate">{option.label}</span>
          )}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** A note starts open when it has text. Clearing the text leaves the field open. */
export function useNote(label: string, text: string) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const id = useId();
  return {
    id,
    label,
    text,
    open: expanded ?? Boolean(text),
    /** The reader opened it, rather than its saved text. */
    asked: expanded === true,
    setOpen: setExpanded,
  };
}
type Note = ReturnType<typeof useNote>;

export function NoteButton({
  note,
  labelClassName = "@max-[26rem]/rating:hidden",
}: {
  note: Note;
  /** Where the button shrinks to its icon. */
  labelClassName?: string;
}) {
  const action = note.open ? "Hide note" : note.text ? "Edit note" : "Add note";
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      tone="muted"
      aria-label={`${action} · ${note.label}`}
      aria-expanded={note.open}
      aria-controls={note.id}
      className="h-7 shrink-0 gap-1.5 px-2 text-xs max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11"
      onClick={() => note.setOpen(!note.open)}
    >
      <Icon
        name={note.text ? "MessageSquare" : "MessageSquarePlus"}
        className="size-3.5"
        aria-hidden
      />
      <span className={labelClassName}>Note</span>
    </Button>
  );
}

function focusNote(field: HTMLTextAreaElement | null) {
  field?.focus();
}

export function NoteField({
  note,
  placeholder,
  disabled,
  className,
  onChange,
}: {
  note: Note;
  placeholder: string;
  disabled: boolean;
  className?: string;
  onChange: (note: string) => void;
}) {
  return (
    <Textarea
      // A note that arrives saved never takes focus.
      ref={note.asked ? focusNote : undefined}
      id={note.id}
      aria-label={`Note · ${note.label}`}
      rows={2}
      value={note.text}
      disabled={disabled}
      maxLength={MAX_NOTE}
      placeholder={placeholder}
      className={cn(
        "field-sizing-content max-h-36 min-h-10 resize-none rounded-none border-0 bg-transparent px-3.5 py-2.5 shadow-none [scrollbar-width:none] focus-visible:ring-0 [&::-webkit-scrollbar]:hidden",
        className,
      )}
      onChange={(event) => {
        note.setOpen(true);
        onChange(event.target.value);
      }}
    />
  );
}

/** One finding's answer: a rating, and a note that opens under it. */
export function FindingRating({
  label,
  rating,
  note: text,
  disabled,
  onChange,
}: {
  label: string;
  rating: FindingFeedback["rating"];
  note: string;
  disabled: boolean;
  onChange: (rating: FindingFeedback["rating"], note: string) => void;
}) {
  const note = useNote(label, text);
  return (
    <div className="flex min-w-0 flex-col @container/rating">
      <div className="flex min-w-0 items-center gap-1 p-1.5">
        <RatingToggle
          label={label}
          options={findingOptions}
          rating={rating}
          disabled={disabled}
          onChange={(next) => onChange(next, text)}
        />
        <span className="ml-auto flex shrink-0">
          <NoteButton note={note} />
        </span>
      </div>
      {note.open ? (
        <NoteField
          note={note}
          placeholder="Add context for this finding…"
          disabled={disabled}
          className="border-t border-border"
          onChange={(next) => onChange(rating, next)}
        />
      ) : null}
    </div>
  );
}

const categories = new Set(
  Object.entries(REVIEW_CATEGORIES).map(([key, name]) =>
    key === name ? name : `${key} · ${name}`,
  ),
);

/** Pull only SlopCop's own two tags out of the prose. Older notes can
 * start with arbitrary inline code, including a file path. */
export function splitTags(comment: ReviewComment): {
  priority: Priority | null;
  category: string | null | undefined;
  text: string;
} {
  const text = comment.body ?? comment.bodyExcerpt;
  const tags = /^`P([0-3])`\s*(?:`([^`\n]+)`\s*)?/.exec(text);
  const priority =
    comment.priority ?? (tags ? recordedPrioritySchema.parse(Number(tags[1])) : null);
  if (!tags) {
    const code = comment.category;
    const category = code && REVIEW_CATEGORIES[code];
    return {
      priority,
      category: category && category !== code ? `${code} · ${category}` : category,
      text,
    };
  }
  const category = categories.has(tags[2]) ? tags[2] : null;
  return { priority, category, text: text.slice(category ? tags[0].length : 4).trimStart() };
}

export function findingLocation({ path, line }: ReviewComment) {
  return path ? `${path}${line === null ? "" : `:${line}`}` : "Inline finding";
}

function FindingHeader({
  comment,
  priority,
  category,
  location,
}: {
  comment: ReviewComment;
  priority: Priority | null;
  category?: string | null;
  location: string;
}) {
  return (
    <div className="flex h-10 min-w-0 items-center gap-2 pr-1.5 pl-3.5 max-md:h-12 pointer-coarse:h-12">
      {priority === null ? null : (
        <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium tabular-nums">
          <PriorityGlyph priority={priority} />P{priority}
        </span>
      )}
      <h4 className="min-w-0 shrink text-xs font-normal text-muted-foreground" title={location}>
        <TruncateStart className="font-mono">{location}</TruncateStart>
      </h4>
      {comment.attribution !== "marker" ? (
        <Badge variant="warning" size="sm">
          Unverified
        </Badge>
      ) : null}
      <span className="ml-auto flex min-w-0 shrink-0 items-center">
        {category ? (
          <span
            className="mr-1.5 max-w-40 truncate text-xs text-muted-foreground @max-[36rem]/reader:hidden"
            title={category}
          >
            {category}
          </span>
        ) : null}
        {comment.diffHunk && comment.path ? (
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              tone="muted"
              aria-label="Code context"
              className="h-7 gap-1.5 px-2 text-xs max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11"
            >
              <Icon name="Code" className="size-3.5" aria-hidden />
              <span className="@max-[36rem]/reader:hidden">Code</span>
            </Button>
          </CollapsibleTrigger>
        ) : null}
        <CommentLink url={comment.url} />
      </span>
    </div>
  );
}

export const FindingCard = memo(function FindingCard({
  id,
  comment,
  item,
  onChange,
  disabled,
}: {
  id: string;
  comment: ReviewComment;
  item?: FindingFeedback;
  onChange: (value: FindingFeedback) => void;
  disabled: boolean;
}) {
  const { priority, category, text } = splitTags(comment);
  const { githubId, shadowId, path, diffHunk } = comment;
  const target = githubId ? { githubId } : shadowId ? { shadowId } : null;
  const location = findingLocation(comment);
  return (
    <article
      id={id}
      tabIndex={-1}
      aria-label={location}
      className="flex min-w-0 scroll-mt-4 flex-col overflow-hidden rounded-lg border border-border bg-card outline-none focus:border-ring"
    >
      <Collapsible className="flex min-w-0 flex-col">
        <FindingHeader
          location={location}
          comment={comment}
          category={category}
          priority={priority}
        />
        <div className="px-3.5 pb-3">
          <CommentBody text={text} excerpt={comment.body === null} />
        </div>
        {diffHunk && path ? (
          <CollapsibleContent>
            <div className="max-h-72 overflow-auto border-t border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <Diff path={path} patch={diffHunk} view="unified" overflow="wrap" />
            </div>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
      {target ? (
        <div className="border-t border-border">
          <FindingRating
            label={location}
            rating={item?.rating ?? null}
            note={item?.note ?? ""}
            disabled={disabled}
            onChange={(rating, note) => onChange({ ...target, rating, note })}
          />
        </div>
      ) : null}
    </article>
  );
});
