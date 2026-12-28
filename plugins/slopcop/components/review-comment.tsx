import { memo, useEffect, useId, useRef, useState } from "react";
import { experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Field, FieldGroup, FieldLabel } from "@bb-plugins/ui/field";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import {
  MAX_NOTE,
  type Feedback,
  type FindingFeedback,
  type ReviewComment,
} from "../lib/feedback-contract";
import { CommentBody, CommentLink } from "./review-markdown";
import { REVIEW_CATEGORIES } from "../lib/types";

export const findingOptions = [
  { value: "valid", label: "Valid", icon: "Check" },
  { value: "false_positive", label: "False positive", short: "False alarm", icon: "X" },
  {
    value: "wrong_priority",
    label: "Wrong priority",
    short: "Priority off",
    icon: "ArrowUpDown",
  },
] as const;

export const reviewOptions = [
  { value: "helpful", label: "Helpful", icon: "CircleCheck" },
  { value: "mixed", label: "Mixed", icon: "Minus" },
  { value: "unhelpful", label: "Unhelpful", icon: "CircleX" },
] as const;

type Rating = NonNullable<FindingFeedback["rating"] | Feedback["rating"]>;

export function RatingField<T extends Rating>({
  label,
  options,
  rating,
  note,
  onChange,
  disabled,
  overall = false,
}: {
  overall?: boolean;
  label: string;
  options: readonly { value: T; label: string; short?: string; icon: string }[];
  rating: T | null;
  note: string;
  onChange: (rating: T | null, note: string) => void;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const open = expanded ?? Boolean(note);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (expanded) field.current?.focus();
  }, [expanded]);
  const id = useId();
  const noteAction = open ? "Hide note" : note ? "Edit note" : "Add note";
  return (
    <FieldGroup className="w-full min-w-0 gap-2 @container/rating">
      <Field orientation="horizontal" className="min-w-0 gap-1.5">
        <ToggleGroup
          type="single"
          spacing={overall ? 0 : 1}
          variant={overall ? "outline" : "default"}
          size="sm"
          aria-label={label}
          value={rating ?? ""}
          disabled={disabled}
          onValueChange={(next) =>
            onChange(options.find((item) => item.value === next)?.value ?? null, note)
          }
          className="min-w-0 max-w-full @max-[24rem]/rating:flex-1"
        >
          {options.map((option) => (
            <ToggleGroupItem
              key={option.value}
              value={option.value}
              title={option.label}
              aria-label={option.label}
              className="min-w-11 shrink px-2 max-md:min-h-11 pointer-coarse:min-h-11 @max-[24rem]/rating:grow @max-[24rem]/rating:px-1.5"
            >
              <Icon
                name={option.icon}
                aria-hidden
                className={
                  overall
                    ? "group-data-[state=on]/toggle:text-primary @max-[24rem]/rating:hidden"
                    : "group-data-[state=on]/toggle:text-primary @max-[29rem]/rating:hidden"
                }
              />
              {option.short ? (
                <>
                  <span className="truncate @max-[20rem]/rating:hidden">{option.label}</span>
                  <span className="truncate @min-[20rem]/rating:hidden">{option.short}</span>
                </>
              ) : (
                <span className="truncate">{option.label}</span>
              )}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          tone="muted"
          aria-label={`${noteAction} · ${label}`}
          aria-expanded={open}
          aria-controls={id}
          className="shrink-0 max-md:h-11 pointer-coarse:h-11 @max-[24rem]/rating:w-11 @max-[24rem]/rating:px-0"
          onClick={() => setExpanded(!open)}
        >
          <Icon
            name={note ? "MessageSquare" : "MessageSquarePlus"}
            data-icon="inline-start"
            aria-hidden
          />
          <span className="@max-[24rem]/rating:hidden">{noteAction}</span>
        </Button>
      </Field>
      {open ? (
        <Field>
          <FieldLabel htmlFor={id} className="sr-only">
            Note · {label}
          </FieldLabel>
          <Textarea
            ref={field}
            id={id}
            rows={2}
            value={note}
            disabled={disabled}
            maxLength={MAX_NOTE}
            placeholder={
              label === "Overall feedback"
                ? "What should SlopCop do differently?"
                : "Add context for this finding…"
            }
            className="max-h-36 min-h-16 resize-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onChange={(event) => {
              setExpanded(true);
              onChange(rating, event.target.value);
            }}
          />
        </Field>
      ) : null}
    </FieldGroup>
  );
}

const categories = new Set(
  Object.entries(REVIEW_CATEGORIES).map(([key, name]) =>
    key === name ? name : `${key} · ${name}`,
  ),
);

/** Pull only SlopCop's own two tags out of the prose. Older notes can
 * start with arbitrary inline code, including a file path. */
export function splitTags(comment: ReviewComment) {
  const text = comment.body ?? comment.bodyExcerpt;
  const tags = /^`P([0-3])`\s*(?:`([^`\n]+)`\s*)?/.exec(text);
  const priority = comment.priority ?? (tags ? Math.min(2, Number(tags[1])) : null);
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

export function PriorityBadge({
  priority,
  category,
}: {
  priority: number | null;
  category?: string | null;
}) {
  if (priority === null) return null;
  return (
    <Badge
      size="sm"
      variant={priority === 0 ? "danger" : priority === 1 ? "warning" : "info"}
      title={category ?? undefined}
    >
      P{priority}
    </Badge>
  );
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
  priority: number | null;
  category?: string | null;
  location: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <PriorityBadge priority={priority} category={category} />
      <h4
        className="min-w-0 shrink text-sm font-medium group-focus/finding:text-primary"
        title={location}
      >
        <TruncateStart className="font-mono text-xs">{location}</TruncateStart>
      </h4>
      {category ? (
        <span
          className="max-w-44 truncate text-xs text-muted-foreground @max-[38rem]/reader:hidden"
          title={category}
        >
          {category}
        </span>
      ) : null}
      {comment.attribution !== "marker" ? <Badge variant="warning">Unverified</Badge> : null}
      <span className="flex-1" />
      {comment.diffHunk && comment.path ? (
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            tone="muted"
            aria-label="Code context"
            className="group/code max-md:min-h-11 pointer-coarse:min-h-11 @max-[36rem]/reader:w-11 @max-[36rem]/reader:px-0"
          >
            <Icon name="FileDiff" data-icon="inline-start" aria-hidden />
            <span className="@max-[36rem]/reader:hidden">Code context</span>
            <Icon
              name="ChevronDown"
              data-icon="inline-end"
              aria-hidden
              className="group-data-[state=open]/code:rotate-180 @max-[36rem]/reader:hidden"
            />
          </Button>
        </CollapsibleTrigger>
      ) : null}
      <CommentLink url={comment.url} />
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
      className="group/finding flex min-w-0 flex-col gap-3 border-t border-border py-5 outline-none first:border-t-0 first:pt-3"
    >
      <Collapsible className="flex min-w-0 flex-col gap-2">
        <FindingHeader
          location={location}
          comment={comment}
          category={category}
          priority={priority}
        />
        <CommentBody text={text} excerpt={comment.body === null} />
        {diffHunk && path ? (
          <CollapsibleContent>
            <div className="mt-1 max-h-72 overflow-auto rounded-md border border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <Diff path={path} patch={diffHunk} view="unified" overflow="wrap" />
            </div>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
      {target ? (
        <RatingField
          label={location}
          options={findingOptions}
          rating={item?.rating ?? null}
          note={item?.note ?? ""}
          disabled={disabled}
          onChange={(rating, note) => onChange({ ...target, rating, note })}
        />
      ) : null}
    </article>
  );
});
